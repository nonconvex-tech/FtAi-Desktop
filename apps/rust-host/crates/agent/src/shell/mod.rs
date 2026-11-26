//! 模型的 `bash`（0.12 的 `tool-bash`，组合同 0.12：后台与到时转后台都开）：名字、说明、参数、校验、给模型看的文本与
//! tool/result 的 `meta`（命令的工作目录）照搬，系统提示里的用法段（`tool:bash`）同样。命令怎么跑见 [`process`]。
//! Windows 上换成 `pwsh`（见文末），两者共用下面的执行、后台与结果。
//!
//! - 每次调用都把进程登记成一个后台任务（crate::jobs）。`run_in_background` 立即返回任务 id；否则等它结束，过了时限
//!   （默认 60 秒）还没结束就转到后台：给出到那时的输出与任务 id，命令接着跑，跑完通知模型。前台等到结束的，任务记录
//!   随之移除。登记被拒（这个会话已有 10 个在跑）时退回只在前台跑，到时限就停下。
//! - 先确认会话的工作目录（crate::working_directory，不在了退回项目目录）；`workdir` 是相对路径时拼在它后面。
//! - 调用取消时停下这条命令（等它结束，最多一个时限），记录随之移除。
//!
//! - 沙箱（0.12 的 `bash-sandbox` 与 sandbox 插件）：按会话的沙箱模式把命令包进运行器（crate::sandbox::runner），完全
//!   访问不包；`sandbox/unconfined` 判定点放行的原样执行。`sandbox_permissions` 加 `justification` 为这一条命令申请更宽的
//!   模式，执行之前经审批。被沙箱拒绝时结果末尾标明并提示可以申请；运行器自己失败时报沙箱不可用，绝不在沙箱外执行。
//!   不再每条命令都问。
//! - Linux 上没有能用的 bwrap 时（宿主启动时探测，crate::sandbox::commands_sandboxed）同下面的 pwsh：命令不进沙箱，注册为
//!   要批准的工具，说明换成逐条批准的说法，不收提权参数。否则模型每条命令都先被拒、再申请完全访问，审批卡上只能「允许
//!   一次」。
//!
//! Windows 上同 0.12 不注册 bash，注册 `pwsh`（0.12 的 @ftai/plugin-tool-pwsh，派生自 `tool-pwsh`）：
//! - 名字、说明、参数与用法段（`tool:pwsh`）照搬；启动参数同 0.12 的 `pwsh-local`（`-NoLogo -NoProfile -NonInteractive
//!   -Command`，命令前接上把输出固定成 UTF-8 的前缀），环境变量不设 `TERM`，默认时限 120 秒（0.12 的 `base` 没有给 pwsh 配）。
//! - 一律不进沙箱，不经 `sandbox/unconfined`：Windows 上没有命令沙箱，等同完全访问执行。批准的关口在 `tools/pre-execute`
//!   （sandbox 插件的命令规则）；工具注册为要审批，命令规则不在时默认结论是每条都问（失败关闭）。
//! - 没有提权参数：每条都已批准，没有可放宽的沙箱。模型仍带上 `sandbox_permissions` 或 `justification` 时报错、不执行
//!   （否则命令规则会当成工具体内另行审批的提权而放过）。

pub(crate) mod api;
pub(crate) mod process;

use std::path::{MAIN_SEPARATOR, Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};

use ftai_ext::{ToolExecution, ToolSchema, Unconfined, UnconfinedPoint};
use ftai_framework::{Context, PluginSpec};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

use self::process::{
    Expiry, Failure, RunResult, SandboxOutcome, Sandboxing, ShellProcess, ShellSpec, Status,
    StreamOutput,
};
use crate::engine::Engine;
use crate::jobs::tools::{dropped_notice, join_channels};
use crate::jobs::{JOBS, JobHooks, JobOutcome, JobRegistry, JobSpec, JobStatus, js_number};
use crate::permissions::SandboxMode;
use crate::registry::{Assemble, TOOLS, Tool, ToolExecutor, ToolResult};
use crate::remote::ENGINE;
use crate::sandbox::{self, Escalation, Policy, runner};

/// 系统提示里 bash 与 pwsh 的用法段（0.12 的 `system-prompt` 的 TOOL_BASH、TOOL_PWSH）。
const TOOL_BASH_ORDER: i32 = 1000;
const TOOL_PWSH_ORDER: i32 = 1010;

/// 这个工具跑哪种 shell。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Shell {
    Bash,
    Pwsh,
}

impl Shell {
    fn name(self) -> &'static str {
        match self {
            Shell::Bash => "bash",
            Shell::Pwsh => "pwsh",
        }
    }

    fn schema(self) -> ToolSchema {
        match self {
            Shell::Bash => schema(self.sandboxed()),
            Shell::Pwsh => pwsh_schema(),
        }
    }

    /// 命令进不进沙箱：bash 看这台机器有没有能用的运行器，pwsh 从不进。第一次调用可能要探测，在阻塞任务里用。
    fn sandboxed(self) -> bool {
        match self {
            Shell::Bash => sandbox::commands_sandboxed(),
            Shell::Pwsh => false,
        }
    }

    /// 默认时限：bash 是 0.12 的 `base` 给 bash-sandbox 配的 60 秒，pwsh 是 `pwsh-local` 自带的 120 秒。
    fn default_timeout_ms(self) -> f64 {
        match self {
            Shell::Bash => 60_000.0,
            Shell::Pwsh => 120_000.0,
        }
    }

    /// 关掉颜色与分页的环境变量（0.12 的 `bash-local` 与 `pwsh-local` 的 ENV_OVERRIDES；`TERM` 是 POSIX 的说法，pwsh 不设）。
    fn env_overrides(self) -> &'static [(&'static str, &'static str)] {
        match self {
            Shell::Bash => &[
                ("NO_COLOR", "1"),
                ("TERM", "dumb"),
                ("PAGER", "cat"),
                ("GIT_PAGER", "cat"),
            ],
            Shell::Pwsh => &[("NO_COLOR", "1"), ("PAGER", "cat"), ("GIT_PAGER", "cat")],
        }
    }
}

/// 提权提示与审批原因里这类操作的叫法。
const SUBJECT: &str = "command";

/// 运行器自己失败时的说明（0.12 的 `tool-bash` 的 sandboxNotes）。
fn runner_failed_note(mode: SandboxMode) -> String {
    format!(
        "[sandbox: the sandbox runner itself failed under {} mode — the command did not run; this is a sandbox problem, not a command failure]",
        mode.as_str()
    )
}

/// 被沙箱拒绝时的标记与提权提示（根据当前会话是否允许审批提权切换重试引导）。
fn denial_notes(mode: SandboxMode, escalation_available: bool) -> [String; 2] {
    [
        sandbox::denial_marker(mode),
        sandbox::escalation_hint_for(SUBJECT, escalation_available),
    ]
}

/// 宿主数据目录下的 profile 名（与 0.12 共用的那个），`FTAI_PROFILE` 与 `FTAI_PROFILE_DIR` 用。
const PROFILE_NAME: &str = "ftai";

/// `description` 参数的说明：它是界面上这次命令的标题，要用用户的语言写；`examples` 只是英文请求下的写法。
fn description_param(examples: &str) -> String {
    format!(
        "Short UI title (5-10 active-voice words in the language of the user’s current request). English examples: {examples}."
    )
}

/// 命令不进沙箱时说明末尾的一句（pwsh 与无可用 bwrap 的 bash 共用）：
/// 按运行环境审批段的说法引用当前会话的审批模式，并说明关闭审批时会直接拒绝。
const UNSANDBOXED_NOTE: &str = "Commands run unsandboxed. Unless full access or an allow rule applies, each command requires approval under this session's approval mode before running (and is rejected when approval is off). The file sandbox applies to file tools only.";

/// 不进沙箱的命令工具带了提权参数时的报错。
fn refused_escalation(shell: Shell) -> String {
    format!(
        "{} does not take sandbox_permissions or justification: commands do not run in a sandbox, and each one is approved before it runs. Run the command again without them.",
        shell.name()
    )
}

/// 构造 `bash` 与 `pwsh` 共用的参数 schema，保持超时、工作目录与后台任务规则一致，仅进沙箱的 `bash` 附加提权参数。
fn shell_parameters(
    command_label: &str,
    examples: &str,
    default_timeout_ms: u64,
    sandboxed: bool,
) -> Value {
    let mut parameters = json!({
        "type": "object",
        "properties": {
            "description": { "type": "string", "description": description_param(examples) },
            "command": { "type": "string", "description": format!("The {command_label} command to execute.") },
            "timeoutMs": { "type": "number", "description": format!("Timeout in ms (default {default_timeout_ms}, max 600000). On expiry it moves to a background job unless 10 background jobs are running (then killed in foreground).") },
            "workdir": { "type": "string", "description": "Working directory (defaults to the current working directory; relative paths resolve against it)." },
            "run_in_background": { "type": "boolean", "description": "Run in background with no timeout and return a job id (use job_output / job_kill). Fails if 10 background jobs are running." }
        },
        "required": ["description", "command"]
    });
    if sandboxed {
        let properties = parameters["properties"]
            .as_object_mut()
            .expect("shell tool properties");
        properties.extend(
            sandbox::escalation_parameters(SUBJECT).map(|(name, value)| (name.to_owned(), value)),
        );
    }
    parameters
}

/// bash 交给模型的定义。`sandboxed` 时讲沙箱拒绝标记与按条件提权；命令不进沙箱时说明末尾换成逐条批准，参数表没有提权的两项（同 pwsh）。
fn schema(sandboxed: bool) -> ToolSchema {
    let note = if sandboxed {
        "Sandboxed calls report policy denials as `[sandbox: operation denied under <mode> mode]`; do not work around them, and follow any escalation note."
    } else {
        UNSANDBOXED_NOTE
    };
    let parameters = shell_parameters(
        "bash",
        r#""ls" → "List files in current directory"; "git status" → "Show working tree status"; "npm install" → "Install package dependencies""#,
        60_000,
        sandboxed,
    );
    ToolSchema {
        name: "bash".into(),
        description: format!(
            "Run a bash command (`bash -c`) and return stdout/stderr. Each call starts a fresh shell; pass `workdir` instead of `cd`. `$FTAI_*` env vars describe this app/session (e.g. `$FTAI_HOST_HOME` for app data, `$FTAI_SESSION_ID`). Long output keeps the tail and saves full output to a reported file path. Pass `description` before `command`. Before deleting or moving, verify the resolved absolute target path; never run it on an unchecked computed path, and guard variables with `${{VAR:?}}` (unset vars expand to empty). {note}"
        ),
        parameters,
    }
}

/// pwsh 交给模型的定义（Windows 上注册，与 `tool:pwsh` 段配合，不在描述里重复 `[exit code: 1]` 规则）。
fn pwsh_schema() -> ToolSchema {
    ToolSchema {
        name: "pwsh".into(),
        description: format!(
            "Run a PowerShell command (`pwsh -Command`) and return stdout/stderr. Each call starts a fresh pwsh process; pass `workdir` instead of `cd`. Use native Windows paths (`C:\\...`) and `$env:NAME` for env vars; `$env:FTAI_*` vars describe this app/session (e.g. `$env:FTAI_HOST_HOME` for app data, `$env:FTAI_SESSION_ID`). Long output keeps the tail and saves full output to a reported file path. Pass `description` before `command`. Before deleting or moving, verify the resolved absolute target path; never run it on an unchecked computed path. Never assign automatic variables like `$HOME` (case-insensitive, so `$home` is the same read-only var). {UNSANDBOXED_NOTE}"
        ),
        parameters: shell_parameters(
            "PowerShell",
            r#""ls" → "List files in current directory"; "git status" → "Show working tree status"; "Get-Process" → "List running processes""#,
            120_000,
            false,
        ),
    }
}

/// pwsh 的用法段（0.12 的 tool-pwsh）。
const PWSH_SECTION: &str = "Non-zero exits are reported as `[exit code: N]` markers; investigate failures before moving on. On Windows a killed process settles as `[exit code: 1]` without a signal marker; treat a bare exit 1 after an interruption as a termination, not a command failure.";

/// 每条 pwsh 命令前接上的（0.12 的 `pwsh-local` 的 ENCODING_PREAMBLE）：Windows PowerShell 5.1 默认按控制台代码页输出，非 ASCII
/// 会乱码；写在第一行、以 `; ` 隔开，报错的行号不变。
const PWSH_PREAMBLE: &str = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); ";

/// 一条 pwsh 命令的启动参数（0.12 的 `pwsh-local` 的 argv）：命令整个作为 `-Command` 的一个参数，由 PowerShell 自己解析，
/// 中间没有别的 shell，不用转义。
fn pwsh_argv(executable: &str, command: &str) -> Vec<String> {
    [
        executable,
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
    ]
    .into_iter()
    .map(str::to_owned)
    .chain([format!("{PWSH_PREAMBLE}{command}")])
    .collect()
}

/// 依次要找的 pwsh（0.12 的 `pwsh-local` 的 candidatePwshPaths）：PowerShell 7 的安装位置，PATH 里每一项下的 `pwsh.exe`
/// （如 Microsoft Store 版；去掉首尾空白与引号，空的跳过），最后是 Windows PowerShell 5.1。
fn pwsh_candidates(env: &dyn Fn(&str) -> Option<String>) -> Vec<PathBuf> {
    let program_files = env("ProgramFiles").unwrap_or_else(|| "C:\\Program Files".into());
    let system_root = env("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    let mut candidates = vec![
        Path::new(&program_files)
            .join("PowerShell")
            .join("7")
            .join("pwsh.exe"),
    ];
    for entry in env("PATH").unwrap_or_default().split(';') {
        let trimmed = entry.trim();
        let trimmed = trimmed.strip_prefix('"').unwrap_or(trimmed);
        let trimmed = trimmed.strip_suffix('"').unwrap_or(trimmed);
        if !trimmed.is_empty() {
            candidates.push(Path::new(trimmed).join("pwsh.exe"));
        }
    }
    candidates.push(
        Path::new(&system_root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe"),
    );
    candidates
}

/// pwsh 的可执行文件（0.12 的 `pwsh-local` 的 resolvePwshPath）：第一个存在的候选，都没有时交给 PATH 找 `pwsh`。看的是这一项本身
/// 而不跟到目标（Store 版是一个执行别名，跟过去会碰到目标的权限）；目录不算。
fn pwsh_executable() -> String {
    pwsh_candidates(&|name| std::env::var(name).ok())
        .into_iter()
        .find(|candidate| {
            std::fs::symlink_metadata(candidate)
                .is_ok_and(|metadata| metadata.is_file() || metadata.file_type().is_symlink())
        })
        .map_or_else(
            || "pwsh".into(),
            |found| found.to_string_lossy().into_owned(),
        )
}

/// 加给命令的环境变量：shell 的覆盖，再是会话的 `FTAI_*` 变量（按名字排序）。0.12 给的是同样几项、名字以 `DSH_`
/// 开头；改名后不再给旧名：它们只在工具说明里告诉过模型，随应用分发的 Skill 与能力包都不读。
fn shell_env(shell: Shell, data_home: &Path, session_id: &str) -> Vec<(String, String)> {
    let home = data_home.to_string_lossy().into_owned();
    let profile_dir = data_home
        .join("profiles")
        .join(PROFILE_NAME)
        .to_string_lossy()
        .into_owned();
    let overrides = shell
        .env_overrides()
        .iter()
        .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()));
    overrides
        .chain([
            ("FTAI_HOST_HOME".into(), home),
            ("FTAI_PROFILE".into(), PROFILE_NAME.into()),
            ("FTAI_PROFILE_DIR".into(), profile_dir),
            ("FTAI_SESSION_ID".into(), session_id.into()),
            ("FTAI_SHELL".into(), "1".into()),
        ])
        .collect()
}

/// 模型跑的命令的环境变量：shell 的覆盖，再是插件给这个会话的（`agents.create`、`resume` 的 `env`，见
/// [`Engine::command_env_of`]），最后是宿主管的 `FTAI_*`（插件盖不掉）。层次同插件自己跑命令时的（api.rs 的 command_env）。
fn model_command_env(engine: &Engine, shell: Shell, session_id: &str) -> Vec<(String, String)> {
    let (managed, mut env): (Vec<_>, Vec<_>) = shell_env(shell, &engine.data_home, session_id)
        .into_iter()
        .partition(|(key, _)| key.starts_with("FTAI_"));
    if let Some(given) = engine.command_env_of(session_id) {
        env.extend(
            given
                .iter()
                .map(|(key, value)| (key.clone(), value.clone())),
        );
    }
    env.extend(managed);
    env
}

/// `workdir` 相对会话目录时直接拼上（同 0.12 的 resolveWorkdir，不规范化）。
fn resolve_workdir(workdir: Option<&str>, cwd: &str) -> String {
    match workdir {
        None => cwd.to_owned(),
        Some(dir) if Path::new(dir).is_absolute() => dir.to_owned(),
        Some(dir) => format!("{cwd}{MAIN_SEPARATOR}{dir}"),
    }
}

/// 截断时接上完整输出的文件。
fn stream_text(output: &StreamOutput) -> String {
    if !output.truncated {
        return output.text.clone();
    }
    let full = output.spill_path.as_deref().unwrap_or("(unavailable)");
    format!("{}\n[output truncated; full output: {full}]", output.text)
}

/// 跑完的命令给模型看的样子（0.12 的 `tool-bash` 的 renderResult）：stdout，标出的 stderr，再是超时、停下、信号或退出码的
/// 标记。非零退出不算失败，由模型自己判断。
fn render_result(result: &RunResult, stopped: Option<&str>) -> String {
    let mut body = stream_text(&result.stdout);
    let err = stream_text(&result.stderr);
    if !err.is_empty() {
        if !body.is_empty() && !body.ends_with('\n') {
            body.push('\n');
        }
        body.push_str("[stderr]\n");
        body.push_str(&err);
    }
    if body.is_empty() {
        body.push_str("(no output)");
    }
    let mut markers = Vec::new();
    if let Some(SandboxOutcome {
        mode,
        denied: true,
        escalation_available,
        ..
    }) = result.sandbox
    {
        markers.extend(denial_notes(mode, escalation_available));
    }
    if result.timed_out {
        markers.push(format!(
            "[timed out after {}ms]",
            js_number(result.timeout_ms)
        ));
    }
    if let Some(stopped) = stopped {
        markers.push(format!("[stopped: {stopped}]"));
    }
    match (&result.signal, result.exit_code) {
        (Some(signal), _) => markers.push(format!("[killed by signal: {signal}]")),
        (None, code) if code != Some(0) => markers.push(format!(
            "[exit code: {}]",
            code.map_or_else(|| "null".into(), |code| code.to_string())
        )),
        _ => {}
    }
    if markers.is_empty() {
        return body;
    }
    if !body.ends_with('\n') {
        body.push('\n');
    }
    body + &markers.join("\n")
}

/// 转到后台时给模型看的（0.12 的 `tool-bash` 的 renderPromoted）。
fn render_promoted(output: &str, timeout_ms: f64, job_id: &str) -> String {
    let output = if output.is_empty() || output.ends_with('\n') {
        output.to_owned()
    } else {
        format!("{output}\n")
    };
    format!(
        "{output}[still running after {}ms; moved to background job {job_id}]\nThe command keeps running in the background. You will be notified when it finishes; read newer output with job_output, stop it with job_kill.",
        js_number(timeout_ms)
    )
}

/// 进程的结局按任务的说法（0.12 的 `tool-bash` 的 processOutcome）：停下的是 `killed`（有信号时写信号），其余是 `completed`
/// 与退出码；被沙箱拒绝或运行器失败时把说明接在后面。
fn process_outcome(process: &ShellProcess) -> JobOutcome {
    let (status, detail) = if process.status() == Status::Killed {
        let detail = process.signal().map_or_else(
            || "killed before exit".to_owned(),
            |signal| format!("signal: {signal}"),
        );
        (JobStatus::Killed, detail)
    } else {
        let code = process.exit_code().unwrap_or(0);
        (JobStatus::Completed, format!("exit code: {code}"))
    };
    let notes: Vec<String> = match process.sandbox() {
        Some(outcome) if outcome.runner_failed => vec![runner_failed_note(outcome.mode)],
        Some(outcome) if outcome.denied => {
            denial_notes(outcome.mode, outcome.escalation_available).into()
        }
        _ => Vec::new(),
    };
    let detail = if notes.is_empty() {
        detail
    } else {
        format!("{detail}; {}", notes.join(" "))
    };
    JobOutcome {
        status,
        detail: Some(detail),
        result: None,
    }
}

/// 命令没有跑起来时的结果：起不来是普通失败，沙箱不可用带错误名与错误码（0.12 的 SandboxUnavailableError）。
fn failure_result(failure: Failure, escalation_available: bool) -> ToolResult {
    match failure {
        Failure::Spawn(message) => ToolResult::error(&message),
        // 只有进沙箱的 bash 会走到这里（运行器自己失败）：说明本身不给做法，补上按当前审批能力的是否可申请说明
        Failure::Unavailable(message) => ToolResult::failed(
            &format!(
                "{message}\n{}",
                sandbox::unconfined_hint_for(SUBJECT, escalation_available)
            ),
            "SandboxUnavailableError",
            "SANDBOX_UNAVAILABLE",
        ),
    }
}

struct Args {
    command: String,
    timeout_ms: Option<f64>,
    workdir: Option<String>,
    background: bool,
    /// 申请的更宽模式；与当前模式相同的申请不算（直接按当前模式跑）。
    escalation: Option<Escalation>,
}

/// 参数的取值（0.12 的 validateBashArgs，pwsh 是 validatePwshArgs）；类型由 schema 先查过。`effective` 是会话的
/// 常设模式：申请的就是它时不校验理由；只给了空白理由、没申请时当作没给。命令不进沙箱（`sandboxed` 为假：pwsh，没有
/// 能用的运行器时的 bash）时不收提权参数。
fn args(
    value: &Value,
    shell: Shell,
    sandboxed: bool,
    effective: SandboxMode,
) -> Result<Args, String> {
    let command = value["command"].as_str().unwrap_or_default();
    if command.trim().is_empty() {
        return Err("invalid command: expected a non-empty string".into());
    }
    if value["description"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .is_empty()
    {
        return Err("invalid description: expected a non-empty string".into());
    }
    let timeout_ms = value["timeoutMs"].as_f64();
    if let Some(timeout) = timeout_ms
        && (!timeout.is_finite() || timeout <= 0.0)
    {
        return Err(format!(
            "invalid timeoutMs: expected a positive number, got {}",
            js_number(timeout)
        ));
    }
    // 参数校验不管未声明的键（null 也算带上了），这里要显式拒绝
    if !sandboxed
        && (value.get("sandbox_permissions").is_some() || value.get("justification").is_some())
    {
        return Err(refused_escalation(shell));
    }
    let requested = value.get("sandbox_permissions").and_then(Value::as_str);
    let escalation =
        if !sandboxed || requested.is_some_and(|mode| SandboxMode::parse(mode) == effective) {
            None
        } else {
            let mut value = value.clone();
            if requested.is_none()
                && value["justification"]
                    .as_str()
                    .is_some_and(|text| text.trim().is_empty())
            {
                value
                    .as_object_mut()
                    .map(|args| args.remove("justification"));
            }
            sandbox::escalation_of(&value)?
        };
    Ok(Args {
        command: command.to_owned(),
        timeout_ms,
        workdir: value["workdir"].as_str().map(str::to_owned),
        background: value["run_in_background"] == Value::Bool(true),
        escalation,
    })
}

/// 原样跑一条 bash 命令的启动参数。
fn bash_argv(command: &str) -> Vec<String> {
    vec!["bash".to_owned(), "-c".to_owned(), command.to_owned()]
}

/// 这条命令怎么跑（0.12 的 `bash-sandbox` 的 execute 与 sandbox 插件的 confine）：完全访问原样跑、不包；`sandbox/unconfined` 放行的
/// 原样跑；其余包进运行器，没有可用的运行器时记下不可用的说明（不起进程）。
async fn launch(
    engine: &Engine,
    exec: &ToolExecution,
    command: &str,
    policy: Policy,
    escalation_available: bool,
) -> (Vec<String>, Option<Sandboxing>) {
    let plain = bash_argv(command);
    if policy.mode == SandboxMode::DangerFullAccess {
        return (plain, None);
    }
    let unconfined = engine
        .ctx
        .waterfall::<UnconfinedPoint, _, _>(
            Unconfined {
                execution: exec.clone(),
                shell: "bash".into(),
                command: command.to_owned(),
                mode: policy.mode.as_str().into(),
            },
            |_| async { false },
        )
        .await;
    if unconfined {
        let sandbox = Sandboxing {
            mode: policy.mode,
            runner: Ok(None),
            escalation_available,
        };
        return (plain, Some(sandbox));
    }
    confined_for(engine, plain, policy, escalation_available).await
}

/// 供 `shell/api.rs` 调用的默认包装（插件自身动作不向模型暴露提权提示开关）。
async fn confined(
    engine: &Engine,
    plain: Vec<String>,
    policy: Policy,
) -> (Vec<String>, Option<Sandboxing>) {
    confined_for(engine, plain, policy, true).await
}

/// 包进这个平台的运行器；没有可用的运行器时记下不可用的说明，不起进程。策略不能是完全访问。
async fn confined_for(
    engine: &Engine,
    plain: Vec<String>,
    policy: Policy,
    escalation_available: bool,
) -> (Vec<String>, Option<Sandboxing>) {
    let mode = policy.mode;
    let homes = engine.sandbox_homes.clone();
    let wrapped = plain.clone();
    let confined = tokio::task::spawn_blocking(move || runner::confine(&wrapped, &policy, &homes))
        .await
        .unwrap_or_else(|error| Err(runner::unavailable(mode, Some(&error.to_string()))));
    match confined {
        Ok(confined) => (
            confined.argv,
            Some(Sandboxing {
                mode,
                runner: Ok(Some(confined.runner)),
                escalation_available,
            }),
        ),
        Err(message) => (
            plain,
            Some(Sandboxing {
                mode,
                runner: Err(message),
                escalation_available,
            }),
        ),
    }
}

/// 进程表：宿主退出时把还在跑的整组结束掉。
type Live = Arc<Mutex<Vec<Weak<ShellProcess>>>>;

struct ShellTool {
    shell: Shell,
    /// pwsh 的可执行文件（宿主启动时找定）；bash 不用。
    executable: String,
    engine: Weak<Engine>,
    jobs: Arc<JobRegistry>,
    live: Live,
}

impl ToolExecutor for ShellTool {
    fn execute(&self, exec: ToolExecution, cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let (engine, jobs, live) = (self.engine.upgrade(), self.jobs.clone(), self.live.clone());
        let (shell, executable) = (self.shell, self.executable.clone());
        async move {
            let Some(engine) = engine else {
                return ToolResult::error("agent engine is gone");
            };
            let value = crate::args::parse(&exec.arguments);
            let violations = crate::args::violations(&shell.schema().parameters, &value);
            if !violations.is_empty() {
                return ToolResult::failed(
                    &format!("invalid arguments: {}", violations.join("; ")),
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }
            // 会话的常设策略与审批提权开关；申请了更宽的模式时在执行任何操作之前经审批（0.12 的 `tool-bash` 的 approveBashEscalation）
            let (standing, escalation_available) = match engine.permissions(&exec.agent.id) {
                Ok(Some(permissions)) => {
                    (permissions.sandbox(), permissions.escalation_available())
                }
                Ok(None) => {
                    return ToolResult::error(&format!("session {} is not open", exec.agent.id));
                }
                Err(error) => return ToolResult::error(&format!("{error:#}")),
            };
            let sandboxed = shell.sandboxed();
            let args = match args(&value, shell, sandboxed, standing.mode) {
                Ok(args) => args,
                Err(message) => return ToolResult::error(&message),
            };
            let policy = match &args.escalation {
                None => standing,
                Some(escalation) => {
                    match sandbox::approve(&engine, &exec, escalation, standing.mode, SUBJECT).await {
                        Ok(mode) => Policy { mode, ..standing },
                        Err(message) => return ToolResult::error(&message),
                    }
                }
            };
            // 先确认会话目录还在（不在了退回项目目录并告诉模型）
            let cwd = match engine.session(&exec.agent.id) {
                Ok(Some(session)) => match engine.ensure_working_directory(&session).await {
                    Ok(cwd) => cwd,
                    Err(error) => return ToolResult::error(&error.to_string()),
                },
                _ => cwd,
            };
            let workdir = resolve_workdir(args.workdir.as_deref(), &cwd.to_string_lossy());
            // 不进沙箱的命令已在派发时经过批准（工具注册为要批准，见 register），原样跑
            let (argv, sandbox) = match shell {
                Shell::Bash if sandboxed => {
                    launch(&engine, &exec, &args.command, policy, escalation_available).await
                }
                Shell::Bash => (bash_argv(&args.command), None),
                Shell::Pwsh => (pwsh_argv(&executable, &args.command), None),
            };
            let spec = ShellSpec {
                argv,
                sandbox,
                workdir: workdir.clone(),
                timeout_ms: args
                    .timeout_ms
                    .unwrap_or(shell.default_timeout_ms())
                    .min(process::MAX_TIMEOUT_MS),
                expiry: Expiry::None,
                env: model_command_env(&engine, shell, &exec.agent.id),
                stdin: None,
            };
            let meta = json!({ "cwd": workdir });
            let owner = exec.agent.id.clone();
            let started = start_job(&jobs, &live, shell, &args.command, &owner, &spec);
            let result = match (args.background, started) {
                (true, Ok(job)) => ToolResult::ok(format!("started background job {}", job.id)),
                (true, Err(message)) => return ToolResult::error(&message),
                (false, Ok(job)) => wait_on_job(&jobs, job, &owner, &spec, escalation_available).await,
                (false, Err(message)) => {
                    tracing::warn!(
                        "{}: job registration refused, running in the foreground with the timeout kill instead: Error: {message}",
                        shell.name()
                    );
                    foreground(
                        &live,
                        ShellSpec {
                            expiry: Expiry::Kill,
                            ..spec
                        },
                        escalation_available,
                    )
                    .await
                }
            };
            if result.is_error {
                return result;
            }
            result.with_meta(meta)
        }
        .boxed()
    }
}

/// 登记好的一次调用：任务 id、起好的进程、停下时的原因。
struct Attached {
    id: String,
    process: Arc<ShellProcess>,
    stopped: Arc<Mutex<Option<String>>>,
}

fn remember(live: &Live, process: &Arc<ShellProcess>) {
    let mut live = live.lock().unwrap();
    live.retain(|process| process.strong_count() > 0);
    live.push(Arc::downgrade(process));
}

/// 把命令登记成任务，进程在登记时起（0.12 的 startJob 与 processJob；Rust 里起进程是同步的，输出来源直接交给注册表）。
fn start_job(
    jobs: &Arc<JobRegistry>,
    live: &Live,
    shell: Shell,
    command: &str,
    owner: &str,
    spec: &ShellSpec,
) -> Result<Attached, String> {
    let mut started = None;
    let id = jobs.start(
        JobSpec {
            kind: shell.name().into(),
            label: command.to_owned(),
            owner: Some(owner.to_owned()),
            output_limit_bytes: None,
        },
        |_| {
            let process = process::spawn(spec);
            remember(live, &process);
            let stopped = Arc::new(Mutex::new(None));
            started = Some((process.clone(), stopped.clone()));
            let (cancel, done) = (process.clone(), process.clone());
            JobHooks {
                cancel: Box::new(move |reason| {
                    *stopped.lock().unwrap() = reason.map(str::to_owned);
                    cancel.kill();
                }),
                done: async move {
                    done.finished().await;
                    process_outcome(&done)
                }
                .boxed(),
                output: process.sources(),
            }
        },
    )?;
    let (process, stopped) = started.expect("started while registering");
    Ok(Attached {
        id,
        process,
        stopped,
    })
}

/// 前台等登记好的命令（0.12 的 waitOnJob）：结束了给结果并移除记录；到时还在跑就转到后台。调用被取消（这个 future
/// 被丢掉）时停下它，等它结束后移除记录。
async fn wait_on_job(
    jobs: &Arc<JobRegistry>,
    attached: Attached,
    owner: &str,
    spec: &ShellSpec,
    escalation_available: bool,
) -> ToolResult {
    let mut stop = StopOnDrop {
        jobs: jobs.clone(),
        id: attached.id.clone(),
        owner: owner.to_owned(),
        timeout_ms: spec.timeout_ms,
        armed: true,
    };
    let view = jobs.wait(&attached.id, spec.timeout_ms, Some(owner)).await;
    stop.armed = false;
    let view = match view {
        Ok(view) => view,
        Err(error) => return ToolResult::error(&error.message),
    };
    if !view.status.terminal() {
        let read = match jobs.read(&attached.id, Some(owner)) {
            Ok(read) => read,
            Err(error) => return ToolResult::error(&error.message),
        };
        let mut output = join_channels(&read.chunks);
        if read.lossy {
            if !output.is_empty() && !output.ends_with('\n') {
                output.push('\n');
            }
            output.push_str(&dropped_notice(&read.job.output.spill_paths));
        }
        return ToolResult::ok(render_promoted(&output, spec.timeout_ms, &attached.id));
    }
    let _ = jobs.remove(&attached.id, Some(owner));
    match attached.process.result().await {
        Ok(result) => {
            let stopped = attached.stopped.lock().unwrap().clone();
            ToolResult::ok(render_result(&result, stopped.as_deref()))
        }
        Err(failure) => failure_result(failure, escalation_available),
    }
}

/// 前台调用被丢掉时停下它的任务（0.12 的 waitOnJob 里的 stop）：模型没见过这个 id，结束后记录随之移除，不通知。
struct StopOnDrop {
    jobs: Arc<JobRegistry>,
    id: String,
    owner: String,
    timeout_ms: f64,
    armed: bool,
}

impl Drop for StopOnDrop {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let (jobs, id, owner, timeout) = (
            self.jobs.clone(),
            std::mem::take(&mut self.id),
            std::mem::take(&mut self.owner),
            self.timeout_ms,
        );
        let _ = jobs.kill(&id, Some(&owner), Some("tool call aborted"));
        tokio::spawn(async move {
            if let Ok(view) = jobs.wait(&id, timeout, Some(&owner)).await
                && view.status.terminal()
            {
                let _ = jobs.remove(&id, Some(&owner));
            }
        });
    }
}

/// 不登记任务、只在前台跑（登记被拒时）：到时限就停下；调用被丢掉时停下。
async fn foreground(live: &Live, spec: ShellSpec, escalation_available: bool) -> ToolResult {
    let process = process::spawn(&spec);
    remember(live, &process);
    struct KillOnDrop(Arc<ShellProcess>, bool);
    impl Drop for KillOnDrop {
        fn drop(&mut self) {
            if self.1 {
                self.0.kill();
            }
        }
    }
    let mut guard = KillOnDrop(process.clone(), true);
    let result = process.result().await;
    guard.1 = false;
    match result {
        Ok(result) => ToolResult::ok(render_result(&result, None)),
        Err(failure) => failure_result(failure, escalation_available),
    }
}

/// bash 与它的用法段作为一个核心插件（0.12 的 tool-bash）；Windows 上不注册。停用或宿主退出时结束还在跑的命令。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("tool-bash", |ctx: Context, (): ()| async move {
        if cfg!(windows) {
            return Ok(());
        }
        // 定义与要不要批准看有没有能用的运行器：在这里探测（Linux 上最多 5 秒），之后各处取缓存
        tokio::task::spawn_blocking(sandbox::commands_sandboxed).await?;
        register(&ctx, Shell::Bash)
    })
    .inject(&[TOOLS.name(), JOBS.name(), ENGINE.name()])
}

/// pwsh 与它的用法段作为一个核心插件（0.12 的 tool-pwsh），只在 Windows 上注册。
pub fn pwsh_plugin() -> PluginSpec {
    PluginSpec::new("tool-pwsh", |ctx: Context, (): ()| async move {
        if !cfg!(windows) {
            return Ok(());
        }
        register(&ctx, Shell::Pwsh)
    })
    .inject(&[TOOLS.name(), JOBS.name(), ENGINE.name()])
}

fn register(ctx: &Context, shell: Shell) -> anyhow::Result<()> {
    let registry = ctx
        .get(TOOLS)
        .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
    let jobs = ctx
        .get(JOBS)
        .ok_or_else(|| anyhow::anyhow!("job registry is gone"))?;
    let engine = ctx
        .get(ENGINE)
        .ok_or_else(|| anyhow::anyhow!("agent engine is gone"))?;
    let live: Live = Arc::default();
    let (executable, section_name, section_order, section_text) = match shell {
        Shell::Bash => (
            String::new(),
            "tool:bash",
            TOOL_BASH_ORDER,
            "Check the [exit code: N] marker on every bash result; investigate failures before moving on.",
        ),
        Shell::Pwsh => (
            pwsh_executable(),
            "tool:pwsh",
            TOOL_PWSH_ORDER,
            PWSH_SECTION,
        ),
    };
    registry.register(
        ctx,
        None,
        Tool {
            schema: shell.schema(),
            executor: Arc::new(ShellTool {
                shell,
                executable,
                engine: Arc::downgrade(&engine),
                jobs,
                live: live.clone(),
            }),
            // 不进沙箱的命令：默认结论是每条都问，放行交给命令规则（见模块说明）
            needs_approval: !shell.sandboxed(),
        },
    )?;
    // 仅在当前步可见对应命令工具时注入其用法段（例如 toolFilter 收起时避免出现悬空提示）
    let tool_name = shell.name();
    registry.section_with(
        ctx,
        None,
        section_name,
        section_order,
        Arc::new(move |input: &Assemble<'_>| {
            if input.tools.iter().any(|tool| tool.schema.name == tool_name) {
                section_text.to_owned()
            } else {
                String::new()
            }
        }),
    );
    ctx.effect(move || {
        for process in live.lock().unwrap().iter().filter_map(Weak::upgrade) {
            process.kill_now();
        }
        process::remove_spill_dir();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stream(text: &str) -> StreamOutput {
        StreamOutput {
            text: text.into(),
            truncated: false,
            spill_path: None,
        }
    }

    fn result(
        stdout: &str,
        stderr: &str,
        exit_code: Option<i32>,
        signal: Option<&str>,
    ) -> RunResult {
        RunResult {
            exit_code,
            signal: signal.map(str::to_owned),
            timed_out: false,
            timeout_ms: 60_000.0,
            stdout: stream(stdout),
            stderr: stream(stderr),
            sandbox: None,
        }
    }

    #[test]
    fn results_render_like_0_12() {
        assert_eq!(
            render_result(&result("hi\n", "", Some(0), None), None),
            "hi\n"
        );
        assert_eq!(
            render_result(&result("", "", Some(0), None), None),
            "(no output)"
        );
        assert_eq!(
            render_result(&result("out", "bad\n", Some(2), None), None),
            "out\n[stderr]\nbad\n[exit code: 2]"
        );
        assert_eq!(
            render_result(
                &result("", "", None, Some("SIGTERM")),
                Some("session archived")
            ),
            "(no output)\n[stopped: session archived]\n[killed by signal: SIGTERM]"
        );
        let mut truncated = result("tail", "", Some(0), None);
        truncated.stdout.truncated = true;
        truncated.timed_out = true;
        assert_eq!(
            render_result(&truncated, None),
            "tail\n[output truncated; full output: (unavailable)]\n[timed out after 60000ms]"
        );
        // 被沙箱拒绝：标记与提权提示排在退出码前面；不可审批时抑制重试指引
        let mut denied = result("", "touch: x: Operation not permitted\n", Some(1), None);
        denied.sandbox = Some(SandboxOutcome {
            mode: SandboxMode::WorkspaceWrite,
            denied: true,
            runner_failed: false,
            escalation_available: true,
        });
        assert_eq!(
            render_result(&denied, None),
            "[stderr]\ntouch: x: Operation not permitted\n[sandbox: operation denied under workspace-write mode]\n[sandbox: escalation available — retry this exact command once with sandbox_permissions (the narrowest wider mode that suffices) + justification; the retry runs only after approval under this session's approval mode]\n[exit code: 1]"
        );
        denied.sandbox = Some(SandboxOutcome {
            mode: SandboxMode::WorkspaceWrite,
            denied: true,
            runner_failed: false,
            escalation_available: false,
        });
        assert_eq!(
            render_result(&denied, None),
            "[stderr]\ntouch: x: Operation not permitted\n[sandbox: operation denied under workspace-write mode]\n[sandbox: sandbox escalation is unavailable in this session]\n[exit code: 1]"
        );
        assert_eq!(
            render_promoted("so far", 1500.0, "bash-3"),
            "so far\n[still running after 1500ms; moved to background job bash-3]\nThe command keeps running in the background. You will be notified when it finishes; read newer output with job_output, stop it with job_kill."
        );
    }

    /// 定义、用法段与启动参数同 0.12 逐字节（样本 `tests/fixtures/pwsh-tool.json` 由 0.12 的代码生成）。
    /// 唯一有意的差别是 `description` 参数的说明：它是界面上的标题，后来加了用用户的语言写，单独核对。
    #[test]
    fn pwsh_matches_0_12_byte_for_byte() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/pwsh-tool.json")).unwrap();
        let schema = pwsh_schema();
        assert_eq!(schema.name, fixture["tool"]["name"]);
        assert_eq!(schema.description, fixture["tool"]["description"]);
        let title = &schema.parameters["properties"]["description"]["description"];
        assert!(
            title
                .as_str()
                .unwrap()
                .contains("in the language of the user’s current request")
        );
        let mut expected = fixture["tool"]["parameters"].clone();
        expected["properties"]["description"]["description"] = title.clone();
        assert_eq!(
            serde_json::to_string(&schema.parameters).unwrap(),
            serde_json::to_string(&expected).unwrap()
        );
        assert_eq!(fixture["section"]["name"], "tool:pwsh");
        assert_eq!(fixture["section"]["text"], PWSH_SECTION);
        let cases = fixture["cases"].as_array().unwrap();
        assert!(cases.len() >= 4);
        for case in cases {
            let argv = pwsh_argv(
                case["executable"].as_str().unwrap(),
                case["command"].as_str().unwrap(),
            );
            assert_eq!(json!(argv), case["argv"], "{}", case["command"]);
        }
    }

    #[test]
    fn pwsh_is_looked_up_in_0_12_order() {
        let env = |name: &str| match name {
            "ProgramFiles" => Some("D:\\Apps".to_owned()),
            "PATH" => Some(" ;C:\\a; \"C:\\b c\" ;;".to_owned()),
            "SystemRoot" => Some("E:\\Win".to_owned()),
            _ => None,
        };
        let expected: Vec<PathBuf> = vec![
            Path::new("D:\\Apps")
                .join("PowerShell")
                .join("7")
                .join("pwsh.exe"),
            Path::new("C:\\a").join("pwsh.exe"),
            Path::new("C:\\b c").join("pwsh.exe"),
            Path::new("E:\\Win")
                .join("System32")
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe"),
        ];
        assert_eq!(pwsh_candidates(&env), expected);
        // 没有这些变量时用 Windows 的默认位置
        let defaults = pwsh_candidates(&|_| None);
        assert_eq!(
            defaults,
            [
                Path::new("C:\\Program Files")
                    .join("PowerShell")
                    .join("7")
                    .join("pwsh.exe"),
                Path::new("C:\\Windows")
                    .join("System32")
                    .join("WindowsPowerShell")
                    .join("v1.0")
                    .join("powershell.exe"),
            ]
        );
    }

    #[test]
    fn pwsh_refuses_escalation_arguments() {
        let call = |extra: Value| {
            let mut value = json!({ "description": "List", "command": "Get-ChildItem" });
            value
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            args(&value, Shell::Pwsh, false, SandboxMode::ReadOnly)
        };
        let refused = "pwsh does not take sandbox_permissions or justification: commands do not run in a sandbox, and each one is approved before it runs. Run the command again without them.";
        for extra in [
            json!({ "sandbox_permissions": "danger-full-access", "justification": "why" }),
            json!({ "justification": "why" }),
            json!({ "sandbox_permissions": null }),
        ] {
            assert_eq!(call(extra).err().as_deref(), Some(refused));
        }
        let plain = call(json!({})).unwrap();
        assert!(plain.escalation.is_none());
        // 别的取值照 bash 先查
        assert_eq!(
            call(json!({ "timeoutMs": -1, "justification": "why" }))
                .err()
                .as_deref(),
            Some("invalid timeoutMs: expected a positive number, got -1")
        );
        // 进沙箱的 bash 照旧收提权参数
        let escalating = json!({ "description": "Fetch", "command": "curl x", "sandbox_permissions": "danger-full-access", "justification": "network" });
        let bash = args(&escalating, Shell::Bash, true, SandboxMode::ReadOnly).unwrap();
        assert!(bash.escalation.is_some());
        // 不进沙箱的 bash 同 pwsh
        assert_eq!(
            args(&escalating, Shell::Bash, false, SandboxMode::ReadOnly)
                .err()
                .as_deref(),
            Some(
                "bash does not take sandbox_permissions or justification: commands do not run in a sandbox, and each one is approved before it runs. Run the command again without them."
            )
        );
        let plain = args(
            &json!({ "description": "List", "command": "ls" }),
            Shell::Bash,
            false,
            SandboxMode::ReadOnly,
        )
        .unwrap();
        assert!(plain.escalation.is_none());
    }

    /// 不进沙箱的 bash：说明末尾与 pwsh 讲同一件事，参数表没有提权的两项；进沙箱时照旧。
    #[test]
    fn unsandboxed_bash_is_described_like_pwsh() {
        let unsandboxed = schema(false);
        assert!(unsandboxed.description.ends_with(UNSANDBOXED_NOTE));
        assert!(pwsh_schema().description.ends_with(UNSANDBOXED_NOTE));
        let properties = |schema: &ToolSchema| {
            schema.parameters["properties"]
                .as_object()
                .unwrap()
                .keys()
                .cloned()
                .collect::<Vec<_>>()
        };
        assert!(!properties(&unsandboxed).contains(&"sandbox_permissions".to_owned()));
        assert!(!properties(&unsandboxed).contains(&"justification".to_owned()));
        let sandboxed = schema(true);
        assert!(!sandboxed.description.contains(UNSANDBOXED_NOTE));
        assert!(properties(&sandboxed).contains(&"sandbox_permissions".to_owned()));
        assert!(properties(&sandboxed).contains(&"justification".to_owned()));
        assert_eq!(
            sandboxed.parameters["properties"]["justification"]["description"],
            sandbox::JUSTIFICATION_DESCRIPTION
        );
        assert!(unsandboxed.description.contains("${VAR:?}"));
        assert!(
            sandboxed.parameters["properties"]["timeoutMs"]["description"]
                .as_str()
                .unwrap()
                .contains("60000")
        );
        assert!(
            pwsh_schema().parameters["properties"]["timeoutMs"]["description"]
                .as_str()
                .unwrap()
                .contains("120000")
        );
    }

    #[test]
    fn workdir_joins_relative_paths_without_normalizing() {
        assert_eq!(resolve_workdir(None, "/w"), "/w");
        assert_eq!(resolve_workdir(Some("/abs"), "/w"), "/abs");
        assert_eq!(
            resolve_workdir(Some("../x"), "/w"),
            format!("/w{MAIN_SEPARATOR}../x")
        );
    }
}
