//! 跑一条命令（`bash -c` 或 `pwsh -Command`；0.12 的 `bash-local`、`pwsh-local` 与 `subprocess-local` 在 macOS 上的做法；
//! Linux 上 0.12 用 systemd scope 收进程树，这里同 macOS 用进程组）。限制取 0.12 的组合：上限 10 分钟，stdout 与 stderr
//! 各留最后 64000 字节，宽限 3 秒；默认时限随 shell（见 crate::shell）。
//!
//! - 环境：宿主的环境变量去掉名字里带 KEY、PASSWORD、SECRET、TOKEN 的与旧名 `DSH_` 开头的，再加上 [`ShellSpec::env`]
//!   （shell 自己的覆盖与会话的 `FTAI_*` 变量，见 crate::shell 的 shell_env）。stdin 是空的，只有插件经 `ctx.shell` 给了 [`ShellSpec::stdin`]
//!   时写进去再关上。
//! - 输出：每条流只留尾部；第一次超出时把整条流写进本进程私有临时目录里的文件，之后接着写，超过 64 MB 就删掉不留。
//!   结果标明截断并给出这个文件。
//! - 沙箱（0.12 的 `bash-sandbox`）：受限的命令按 [`ShellSpec::argv`] 起运行器（crate::sandbox::runner）。跑完按运行器的说法
//!   判断是否被沙箱拒绝、运行器自己是否失败；运行器失败或起不来时命令没有跑，结果是沙箱不可用。
//! - 进程：自成一个进程组。停下时先给整组 SIGTERM，宽限期过了还有进程就 SIGKILL。直接子进程退出后再等输出管道关上，
//!   最多一个宽限期（留在后台的孙进程占着管道时不一直等）。到时限时（只在不转后台的执行里）同样停下并标明超时。

use std::collections::VecDeque;
use std::ffi::OsString;
use std::io::Write;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::sync::watch;

use crate::jobs::{Channel, JobSource, SourceRead};
use crate::permissions::SandboxMode;
use crate::sandbox::runner::{self, Runner};

/// 时限的上限（毫秒），每条流留的字节数，完整输出文件的上限，停下时的宽限。
pub(crate) const MAX_TIMEOUT_MS: f64 = 600_000.0;
const MAX_OUTPUT_BYTES: usize = 64_000;
const MAX_SPILL_BYTES: u64 = 64 * 1024 * 1024;
const GRACE: Duration = Duration::from_secs(3);

/// 宿主环境变量里不交给命令的（同 0.12）：名字里带 KEY、PASSWORD、SECRET、TOKEN 的，与 `DSH_` 开头的。后者是 0.12
/// 给命令的变量的旧名，宿主不再给；用户环境里遗留的也不交出去，免得命令与模型把它们当成仍然有效。
fn sensitive(key: &str) -> bool {
    let upper = key.to_uppercase();
    ["KEY", "PASSWORD", "SECRET", "TOKEN"]
        .iter()
        .any(|word| upper.contains(word))
        || upper.starts_with("DSH_")
        // 启动入口给插件的命令行与 stdio：模型的命令里再起一个宿主或插件进程时，不能当成它自己的
        || upper.starts_with("FTAI_APP_")
}

/// 到时限时怎么办：停下（前台），或不管（登记成任务的，到时由工具转到后台）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Expiry {
    Kill,
    None,
}

pub(crate) struct ShellSpec {
    /// 起的程序与参数：`bash -c <命令>`（受限时包在运行器里）或 `pwsh … -Command <命令>`。
    pub argv: Vec<String>,
    /// 工作目录（同 0.12，相对路径拼在会话目录后面，不规范化）。
    pub workdir: String,
    pub timeout_ms: f64,
    pub expiry: Expiry,
    /// 加给命令的环境变量：shell 自己的覆盖与会话的 `FTAI_*` 变量。
    pub env: Vec<(String, String)>,
    /// 受限执行时的沙箱；完全访问时没有。
    pub sandbox: Option<Sandboxing>,
    /// 写给命令的 stdin，写完关上；没有时 stdin 是空的。
    pub stdin: Option<String>,
}

/// 一条受限执行的命令怎么包（0.12 的 `bash-sandbox` 记下的 processFacts）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Sandboxing {
    pub mode: SandboxMode,
    /// 包它的运行器；None 是命令规则放行、原样执行（没有可据以判断被拒的说法）；Err 是沙箱不可用的说明，不起进程。
    pub runner: Result<Option<Runner>, String>,
    /// 当前会话是否允许申请审批提权；传给被拒与不可用结果的提示渲染。
    pub escalation_available: bool,
}

/// 受限执行跑完后的沙箱事实（0.12 的 `proc.sandbox`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SandboxOutcome {
    pub mode: SandboxMode,
    /// 被沙箱拒绝：非零退出且 stderr 里有运行器的被拒说法。
    pub denied: bool,
    /// 运行器自己失败，命令没有跑。
    pub runner_failed: bool,
    /// 当前会话是否允许申请审批提权。
    pub escalation_available: bool,
}

/// 命令没有跑起来的原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Failure {
    /// 起不来（`spawn bash ENOENT`）。
    Spawn(String),
    /// 沙箱不可用（0.12 的 SandboxUnavailableError，错误码 `SANDBOX_UNAVAILABLE`）。
    Unavailable(String),
}

impl Failure {
    /// 任务输出里的写法（Node 的 `String(error)`）。
    fn note(&self) -> String {
        match self {
            Failure::Spawn(message) => format!("Error: {message}"),
            Failure::Unavailable(message) => format!("SandboxUnavailableError: {message}"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Status {
    Running,
    Completed,
    Killed,
}

/// 一条流的结果：留下的尾部、是否截断、完整输出的文件。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StreamOutput {
    pub text: String,
    pub truncated: bool,
    pub spill_path: Option<String>,
}

/// 跑完的结果（0.12 的 ShellRunResult）。
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct RunResult {
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    pub timed_out: bool,
    pub timeout_ms: f64,
    pub stdout: StreamOutput,
    pub stderr: StreamOutput,
    /// 受限执行的沙箱事实。
    pub sandbox: Option<SandboxOutcome>,
}

struct Exit {
    status: Status,
    exit_code: Option<i32>,
    signal: Option<String>,
    /// 没有跑起来的原因，没有结果。
    failure: Option<Failure>,
    /// 受限执行跑完后的沙箱事实，与运行器失败时它报错的那一行（或起不来的原因）。
    sandbox: Option<SandboxOutcome>,
    runner_failure: Option<String>,
}

pub(crate) struct ShellProcess {
    exit: Mutex<Exit>,
    /// 受限执行的模式（结果里报沙箱不可用时用）。
    mode: Option<SandboxMode>,
    stdout: Arc<Mutex<Collector>>,
    stderr: Arc<Mutex<Collector>>,
    done: watch::Receiver<bool>,
    pid: Option<u32>,
    terminating: AtomicBool,
    timed_out: AtomicBool,
    timeout_ms: f64,
}

impl ShellProcess {
    pub fn status(&self) -> Status {
        self.exit.lock().unwrap().status
    }

    pub fn exit_code(&self) -> Option<i32> {
        self.exit.lock().unwrap().exit_code
    }

    pub fn signal(&self) -> Option<String> {
        self.exit.lock().unwrap().signal.clone()
    }

    /// 受限执行跑完后的沙箱事实。
    pub fn sandbox(&self) -> Option<SandboxOutcome> {
        self.exit.lock().unwrap().sandbox
    }

    /// 等进程结束（直接子进程退出、输出管道关上或宽限期过了）。
    pub async fn finished(&self) {
        let mut done = self.done.clone();
        let _ = done.wait_for(|done| *done).await;
    }

    /// 停下（0.12 的 `kill`）：还在跑时记作停下并终止整组，返回是否这次停下的。
    pub fn kill(&self) -> bool {
        {
            let mut exit = self.exit.lock().unwrap();
            if exit.status != Status::Running {
                return false;
            }
            exit.status = Status::Killed;
        }
        self.terminate();
        true
    }

    /// 给整组 SIGTERM，宽限期过了还有进程就 SIGKILL。只做一次。
    fn terminate(&self) {
        if self.terminating.swap(true, Ordering::SeqCst) {
            return;
        }
        let Some(pid) = self.pid else {
            return;
        };
        signal_group(pid, false);
        tokio::spawn(async move {
            tokio::time::sleep(GRACE).await;
            if group_alive(pid) {
                signal_group(pid, true);
            }
        });
    }

    /// 宿主退出时立即结束整组。
    pub fn kill_now(&self) {
        if let Some(pid) = self.pid
            && group_alive(pid)
        {
            signal_group(pid, true);
        }
    }

    /// 跑完的结果；没有跑起来时是原因。运行器自己失败或起不来时是沙箱不可用（0.12 的 `bash-sandbox` 的 decorateResult）。
    pub async fn result(&self) -> Result<RunResult, Failure> {
        self.finished().await;
        let exit = self.exit.lock().unwrap();
        if let (Some(detail), Some(mode)) = (&exit.runner_failure, self.mode) {
            return Err(Failure::Unavailable(runner::unavailable(
                mode,
                Some(detail),
            )));
        }
        if let Some(failure) = &exit.failure {
            return Err(failure.clone());
        }
        Ok(RunResult {
            sandbox: exit.sandbox,
            exit_code: exit.exit_code,
            signal: exit.signal.clone(),
            timed_out: self.timed_out.load(Ordering::SeqCst),
            timeout_ms: self.timeout_ms,
            stdout: self.stdout.lock().unwrap().output(),
            stderr: self.stderr.lock().unwrap().output(),
        })
    }

    /// stdout 与 stderr 作为任务的输出来源（不消费）。起不来时 stderr 上是原因（0.12 的 provider failure note）。
    pub fn sources(self: &Arc<Self>) -> Vec<Arc<dyn JobSource>> {
        vec![
            Arc::new(Source {
                process: self.clone(),
                channel: Channel::Stdout,
            }),
            Arc::new(Source {
                process: self.clone(),
                channel: Channel::Stderr,
            }),
        ]
    }
}

struct Source {
    process: Arc<ShellProcess>,
    channel: Channel,
}

impl JobSource for Source {
    fn channel(&self) -> Option<Channel> {
        Some(self.channel)
    }

    fn read(&self, from: u64) -> SourceRead {
        if self.channel == Channel::Stderr
            && let Some(failure) = &self.process.exit.lock().unwrap().failure
        {
            let note = format!(
                "subprocess failed before reporting an outcome: {}",
                failure.note()
            );
            let start = (from as usize).min(note.len());
            return SourceRead {
                text: String::from_utf8_lossy(&note.as_bytes()[start..]).into_owned(),
                next_offset: note.len() as u64,
                lossy: false,
                spill_path: None,
            };
        }
        // 进程只有这两条流（[`ShellProcess::sources`]）
        let collector = if self.channel == Channel::Stderr {
            &self.process.stderr
        } else {
            &self.process.stdout
        };
        collector.lock().unwrap().read_from(from)
    }
}

/// 起命令。起不来时返回的进程已经结束，结果是原因。
pub(crate) fn spawn(spec: &ShellSpec) -> Arc<ShellProcess> {
    let (done_tx, done) = watch::channel(false);
    let stdout = Arc::new(Mutex::new(Collector::new("stdout")));
    let stderr = Arc::new(Mutex::new(Collector::new("stderr")));
    let (mode, escalation_available) = match &spec.sandbox {
        Some(sandbox) => (Some(sandbox.mode), sandbox.escalation_available),
        None => (None, true),
    };
    let runner = match &spec.sandbox {
        // 沙箱不可用：不起进程（0.12 里包命令这一步就失败）
        Some(Sandboxing {
            runner: Err(message),
            ..
        }) => {
            done_tx.send_replace(true);
            return failed(
                spec,
                stdout,
                stderr,
                done,
                Failure::Unavailable(message.clone()),
                None,
            );
        }
        Some(Sandboxing {
            runner: Ok(runner), ..
        }) => *runner,
        None => None,
    };
    let (program, args) = spec.argv.split_first().expect("a program to run");
    let mut command = tokio::process::Command::new(program);
    command
        .args(args)
        .current_dir(&spec.workdir)
        .env_clear()
        .envs(child_env(&spec.env))
        .stdin(if spec.stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    command.process_group(0);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            done_tx.send_replace(true);
            let failure = spawn_failure(program, &spec.workdir, &error);
            // 运行器本身起不来（不在 PATH 上或不能执行，工作目录没问题）：命令没有跑，算运行器失败（0.12 的 isRunnerSpawnFailure）
            let runner_failure = (runner.is_some()
                && matches!(
                    error.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied
                )
                && usable_workdir(&spec.workdir))
            .then(|| format!("Error: {failure}"));
            return failed(
                spec,
                stdout,
                stderr,
                done,
                Failure::Spawn(failure),
                runner_failure,
            );
        }
    };
    if let (Some(input), Some(mut pipe)) = (spec.stdin.clone(), child.stdin.take()) {
        // 另起任务：命令不读 stdin 时写满管道会卡住；写完（或命令退出、管道断开）随任务结束关上
        tokio::spawn(async move {
            let _ = tokio::io::AsyncWriteExt::write_all(&mut pipe, input.as_bytes()).await;
        });
    }
    let process = Arc::new(ShellProcess {
        exit: Mutex::new(Exit {
            status: Status::Running,
            exit_code: None,
            signal: None,
            failure: None,
            sandbox: None,
            runner_failure: None,
        }),
        mode,
        stdout: stdout.clone(),
        stderr: stderr.clone(),
        done,
        pid: child.id(),
        terminating: AtomicBool::new(false),
        timed_out: AtomicBool::new(false),
        timeout_ms: spec.timeout_ms,
    });
    let readers = [
        (child.stdout.take().map(Pipe::Out), stdout),
        (child.stderr.take().map(Pipe::Err), stderr),
    ]
    .map(|(pipe, collector)| {
        tokio::spawn(async move {
            let Some(mut pipe) = pipe else {
                return;
            };
            let mut buffer = vec![0; 64 * 1024];
            while let Ok(read) = pipe.read(&mut buffer).await
                && read > 0
            {
                collector.lock().unwrap().push(&buffer[..read]);
            }
        })
    });
    if spec.expiry == Expiry::Kill {
        let process = Arc::downgrade(&process);
        let limit = Duration::from_secs_f64(spec.timeout_ms / 1000.0);
        tokio::spawn(async move {
            tokio::time::sleep(limit).await;
            if let Some(process) = process.upgrade()
                && process.status() == Status::Running
                && !*process.done.borrow()
            {
                process.timed_out.store(true, Ordering::SeqCst);
                process.terminate();
            }
        });
    }
    let watcher = process.clone();
    tokio::spawn(async move {
        let status = child.wait().await;
        // 直接子进程退出了：等输出管道关上，最多一个宽限期，之后不再收
        let [mut out, mut err] = readers;
        let drained = async {
            let _ = (&mut out).await;
            let _ = (&mut err).await;
        };
        let _ = tokio::time::timeout(GRACE, drained).await;
        out.abort();
        err.abort();
        let (exit_code, signal) = match status {
            Ok(status) => (status.code(), signal_of(&status)),
            Err(_) => (None, None),
        };
        {
            let mut exit = watcher.exit.lock().unwrap();
            if exit.status == Status::Running {
                let stopped = watcher.timed_out.load(Ordering::SeqCst)
                    || watcher.terminating.load(Ordering::SeqCst);
                exit.status = if stopped || signal.is_some() {
                    Status::Killed
                } else {
                    Status::Completed
                };
            }
            exit.exit_code = exit_code;
            exit.signal = signal;
            // 受限执行：运行器自己报错的算运行器失败，否则按被拒的说法判断（0.12 的 `bash-sandbox` 的 onProcessDone）
            if let Some(mode) = watcher.mode {
                let stderr = watcher.stderr.lock().unwrap().output().text;
                let failure = runner.and_then(|runner| {
                    runner::runner_failure(exit_code, &stderr, runner.failure_signatures())
                });
                let denied = failure.is_none()
                    && runner.is_some_and(|runner| {
                        runner::denied(exit_code, &stderr, runner.denial_signatures())
                    });
                exit.sandbox = Some(SandboxOutcome {
                    mode,
                    denied,
                    runner_failed: failure.is_some(),
                    escalation_available,
                });
                exit.runner_failure = failure;
            }
        }
        watcher.stdout.lock().unwrap().seal();
        watcher.stderr.lock().unwrap().seal();
        done_tx.send_replace(true);
    });
    process
}

enum Pipe {
    Out(tokio::process::ChildStdout),
    Err(tokio::process::ChildStderr),
}

impl Pipe {
    async fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Pipe::Out(pipe) => pipe.read(buffer).await,
            Pipe::Err(pipe) => pipe.read(buffer).await,
        }
    }
}

/// 没有跑起来的进程：已经结束，结果是原因。运行器起不来时同时记下运行器失败。
fn failed(
    spec: &ShellSpec,
    stdout: Arc<Mutex<Collector>>,
    stderr: Arc<Mutex<Collector>>,
    done: watch::Receiver<bool>,
    failure: Failure,
    runner_failure: Option<String>,
) -> Arc<ShellProcess> {
    let (mode, escalation_available) = match &spec.sandbox {
        Some(sandbox) => (Some(sandbox.mode), sandbox.escalation_available),
        None => (None, true),
    };
    Arc::new(ShellProcess {
        exit: Mutex::new(Exit {
            status: Status::Killed,
            exit_code: None,
            signal: None,
            failure: Some(failure),
            sandbox: runner_failure
                .as_ref()
                .and(mode)
                .map(|mode| SandboxOutcome {
                    mode,
                    denied: false,
                    runner_failed: true,
                    escalation_available,
                }),
            runner_failure,
        }),
        mode,
        stdout,
        stderr,
        done,
        pid: None,
        terminating: AtomicBool::new(true),
        timed_out: AtomicBool::new(false),
        timeout_ms: spec.timeout_ms,
    })
}

/// 起不来的原因：先区分工作目录本身不可用的情况（避免把目录不存在误报成 `spawn bash ENOENT`），
/// 工作目录可用时按 Node 风格给出 `spawn <program> <errno>`。
fn spawn_failure(program: &str, workdir: &str, error: &std::io::Error) -> String {
    if !usable_workdir(workdir) {
        return match std::fs::metadata(workdir) {
            Ok(metadata) if !metadata.is_dir() => {
                format!("working directory is not a directory: {workdir}")
            }
            Ok(_) => format!("working directory is not accessible: {workdir}"),
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                format!("working directory is not accessible: {workdir}")
            }
            Err(_) => format!("working directory does not exist: {workdir}"),
        };
    }
    let code = match error.kind() {
        std::io::ErrorKind::NotFound => "ENOENT".to_owned(),
        std::io::ErrorKind::PermissionDenied => "EACCES".to_owned(),
        _ => error.to_string(),
    };
    format!("spawn {program} {code}")
}

/// 工作目录是能进的目录（0.12 的 `sandbox` 的 isUsableWorkdir）：起不来时据此分清是运行器的问题还是工作目录的问题。
fn usable_workdir(path: &str) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(path) = std::ffi::CString::new(std::path::Path::new(path).as_os_str().as_bytes())
        else {
            return false;
        };
        // SAFETY: 只把以 NUL 结尾的路径交给 access，不保留指针
        metadata.is_dir() && unsafe { libc::access(path.as_ptr(), libc::X_OK) } == 0
    }
    #[cfg(not(unix))]
    metadata.is_dir()
}

fn child_env(extra: &[(String, String)]) -> Vec<(OsString, OsString)> {
    let mut env: Vec<(OsString, OsString)> = std::env::vars_os()
        .filter(|(key, _)| !sensitive(&key.to_string_lossy()))
        .collect();
    for (key, value) in extra.iter().cloned() {
        env.retain(|(existing, _)| existing.to_string_lossy() != key);
        env.push((key.into(), value.into()));
    }
    env
}

#[cfg(unix)]
fn signal_of(status: &std::process::ExitStatus) -> Option<String> {
    std::os::unix::process::ExitStatusExt::signal(status).map(signal_name)
}

#[cfg(not(unix))]
fn signal_of(_status: &std::process::ExitStatus) -> Option<String> {
    None
}

/// 信号名，同 Node 的 `child.signalCode`。
#[cfg(unix)]
fn signal_name(signal: i32) -> String {
    let names = [
        (libc::SIGHUP, "SIGHUP"),
        (libc::SIGINT, "SIGINT"),
        (libc::SIGQUIT, "SIGQUIT"),
        (libc::SIGILL, "SIGILL"),
        (libc::SIGTRAP, "SIGTRAP"),
        (libc::SIGABRT, "SIGABRT"),
        (libc::SIGBUS, "SIGBUS"),
        (libc::SIGFPE, "SIGFPE"),
        (libc::SIGKILL, "SIGKILL"),
        (libc::SIGUSR1, "SIGUSR1"),
        (libc::SIGSEGV, "SIGSEGV"),
        (libc::SIGUSR2, "SIGUSR2"),
        (libc::SIGPIPE, "SIGPIPE"),
        (libc::SIGALRM, "SIGALRM"),
        (libc::SIGTERM, "SIGTERM"),
        (libc::SIGCHLD, "SIGCHLD"),
        (libc::SIGCONT, "SIGCONT"),
        (libc::SIGSTOP, "SIGSTOP"),
        (libc::SIGTSTP, "SIGTSTP"),
        (libc::SIGTTIN, "SIGTTIN"),
        (libc::SIGTTOU, "SIGTTOU"),
        (libc::SIGURG, "SIGURG"),
        (libc::SIGXCPU, "SIGXCPU"),
        (libc::SIGXFSZ, "SIGXFSZ"),
        (libc::SIGVTALRM, "SIGVTALRM"),
        (libc::SIGPROF, "SIGPROF"),
        (libc::SIGWINCH, "SIGWINCH"),
        (libc::SIGIO, "SIGIO"),
        (libc::SIGSYS, "SIGSYS"),
    ];
    names
        .iter()
        .find(|(number, _)| *number == signal)
        .map_or_else(|| format!("SIG{signal}"), |(_, name)| (*name).to_owned())
}

/// 给整个进程组发 SIGTERM 或 SIGKILL。
#[cfg(unix)]
fn signal_group(pid: u32, force: bool) {
    let signal = if force { libc::SIGKILL } else { libc::SIGTERM };
    // SAFETY: 只发信号，不读写内存；进程组 id 就是起命令时的 pid
    unsafe {
        libc::kill(-(pid as i32), signal);
    }
}

/// 进程组里还有进程。
#[cfg(unix)]
fn group_alive(pid: u32) -> bool {
    // SAFETY: 信号 0 只检查能否发送
    unsafe { libc::kill(-(pid as i32), 0) == 0 }
}

/// Windows 上没有进程组：同 0.12 用 `taskkill /T /F` 结束整棵树（0.12 在 Windows 上不用 bash 工具，见 crate::shell）。
#[cfg(not(unix))]
fn signal_group(pid: u32, _force: bool) {
    let _ = std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(not(unix))]
fn group_alive(_pid: u32) -> bool {
    false
}

/// 本进程私有的完整输出目录（0.12 的 privateSpillDir），第一次用时建。
fn spill_dir() -> Option<&'static PathBuf> {
    static DIR: OnceLock<Option<PathBuf>> = OnceLock::new();
    DIR.get_or_init(|| {
        crate::spill::private_temp_dir(&std::env::temp_dir(), "ftai-subprocess-").ok()
    })
    .as_ref()
}

/// 宿主退出时删掉空的完整输出目录（同 0.12：里面的文件留着，模型拿到过它们的路径）。
pub(crate) fn remove_spill_dir() {
    if let Some(dir) = spill_dir() {
        let _ = std::fs::remove_dir(dir);
    }
}

/// 一条流的收集（0.12 的 `subprocess-local` 的 OutputCollector）：只留尾部，第一次超出时开始把整条流写进文件。
struct Collector {
    label: &'static str,
    retained: VecDeque<u8>,
    total: u64,
    dropped: bool,
    spill: Option<(std::fs::File, PathBuf)>,
    spill_path: Option<PathBuf>,
    spill_disabled: bool,
}

impl Collector {
    fn new(label: &'static str) -> Collector {
        Collector {
            label,
            retained: VecDeque::new(),
            total: 0,
            dropped: false,
            spill: None,
            spill_path: None,
            spill_disabled: false,
        }
    }

    fn push(&mut self, chunk: &[u8]) {
        self.total += chunk.len() as u64;
        let overflows = self.retained.len() + chunk.len() > MAX_OUTPUT_BYTES;
        if !self.spill_disabled && (overflows || self.spill.is_some()) {
            self.spill_all(chunk);
        }
        self.retained.extend(chunk);
        if self.retained.len() > MAX_OUTPUT_BYTES {
            let excess = self.retained.len() - MAX_OUTPUT_BYTES;
            self.retained.drain(..excess);
            self.dropped = true;
        }
    }

    fn spill_all(&mut self, chunk: &[u8]) {
        if self.total > MAX_SPILL_BYTES {
            self.discard_spill();
            return;
        }
        let written = (|| -> std::io::Result<()> {
            if self.spill.is_none() {
                let dir = spill_dir().ok_or_else(|| std::io::Error::other("no spill directory"))?;
                static COUNTER: AtomicU64 = AtomicU64::new(0);
                let name = format!(
                    "ftai-subprocess-{}-{}-{:012x}-{}.log",
                    std::process::id(),
                    COUNTER.fetch_add(1, Ordering::Relaxed) + 1,
                    rand::random::<u64>() & 0xffff_ffff_ffff,
                    self.label
                );
                let path = dir.join(name);
                let mut file = crate::spill::private_file(&path)?;
                let (head, tail) = self.retained.as_slices();
                file.write_all(head)?;
                file.write_all(tail)?;
                self.spill = Some((file, path.clone()));
                self.spill_path = Some(path);
            }
            let (file, _) = self.spill.as_mut().expect("opened above");
            file.write_all(chunk)
        })();
        if let Err(error) = written {
            tracing::warn!(
                "shell could not write the complete {} stream to its spill file; the result keeps only the in-memory tail and reports no full-output path: {error}",
                self.label
            );
            self.discard_spill();
        }
    }

    fn discard_spill(&mut self) {
        self.spill_disabled = true;
        self.spill = None;
        if let Some(path) = self.spill_path.take() {
            let _ = std::fs::remove_file(path);
        }
    }

    fn read_from(&self, from: u64) -> SourceRead {
        let window_start = self.total - self.retained.len() as u64;
        let lossy = from < window_start;
        let skip = if lossy {
            0
        } else {
            (from - window_start) as usize
        };
        let bytes: Vec<u8> = self.retained.iter().skip(skip).copied().collect();
        SourceRead {
            text: String::from_utf8_lossy(&bytes).into_owned(),
            next_offset: self.total,
            lossy,
            spill_path: self
                .spill_path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
        }
    }

    /// 写完了：关上完整输出的文件，路径留着。
    fn seal(&mut self) {
        self.spill = None;
    }

    fn output(&self) -> StreamOutput {
        let read = self.read_from(0);
        StreamOutput {
            text: read.text,
            truncated: read.lossy,
            spill_path: read.spill_path,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collector_keeps_the_tail_and_spills_the_whole_stream() {
        let mut collector = Collector::new("stdout");
        collector.push(&vec![b'a'; MAX_OUTPUT_BYTES - 1]);
        assert!(collector.spill_path.is_none());
        collector.push(b"bc");
        collector.push(b"d");
        let output = collector.output();
        assert!(output.truncated);
        assert_eq!(output.text.len(), MAX_OUTPUT_BYTES);
        assert!(output.text.ends_with("abcd"));
        collector.seal();
        let saved = std::fs::read(output.spill_path.unwrap()).unwrap();
        assert_eq!(saved.len(), MAX_OUTPUT_BYTES + 2);
        assert!(saved.ends_with(b"abcd"));
        // 从窗口里的位置接着读不算有损；滑出窗口的算
        assert_eq!(collector.read_from(collector.total - 1).text, "d");
        assert!(collector.read_from(0).lossy);
    }

    #[test]
    fn sensitive_variables_stay_with_the_host() {
        assert!(sensitive("OPENAI_API_KEY"));
        assert!(sensitive("github_token"));
        assert!(sensitive("DSH_HOME"));
        assert!(sensitive("FTAI_APP_ARGS"));
        assert!(sensitive("FTAI_APP_STDIN"));
        assert!(!sensitive("PATH"));
        assert!(!sensitive("HOME"));
    }

    fn sandboxed(argv: &[&str], runner: Result<Option<Runner>, String>) -> ShellSpec {
        ShellSpec {
            argv: argv.iter().map(|arg| (*arg).to_owned()).collect(),
            workdir: std::env::temp_dir().to_string_lossy().into_owned(),
            timeout_ms: 60_000.0,
            expiry: Expiry::Kill,
            env: Vec::new(),
            sandbox: Some(Sandboxing {
                mode: SandboxMode::ReadOnly,
                runner,
                escalation_available: true,
            }),
            stdin: None,
        }
    }

    /// 运行器的失败与被拒（0.12 的 `bash-sandbox`）：这里用 bash 冒充运行器，按它的说法输出。
    #[cfg(unix)]
    #[tokio::test]
    async fn runner_failures_and_denials_are_told_apart() {
        let run = |argv: &'static [&'static str], runner| async move {
            let process = spawn(&sandboxed(argv, runner));
            let result = process.result().await;
            (result, process.sandbox())
        };
        let seatbelt = Ok(Some(Runner::Seatbelt));
        // 运行器自己报错：命令没有跑，结果是沙箱不可用，带上报错的那一行
        let (failed, outcome) = run(
            &[
                "bash",
                "-c",
                "echo 'sandbox-exec: sandbox_apply: Operation not permitted' >&2; exit 71",
            ],
            seatbelt.clone(),
        )
        .await;
        assert_eq!(
            failed.unwrap_err(),
            Failure::Unavailable(runner::unavailable(
                SandboxMode::ReadOnly,
                Some("sandbox-exec: sandbox_apply: Operation not permitted")
            ))
        );
        assert!(outcome.unwrap().runner_failed);
        // 被拒：非零退出且有被拒的说法
        let (denied, outcome) = run(
            &[
                "bash",
                "-c",
                "echo 'touch: x: Operation not permitted' >&2; exit 1",
            ],
            seatbelt.clone(),
        )
        .await;
        assert_eq!(
            denied.unwrap().sandbox,
            Some(SandboxOutcome {
                mode: SandboxMode::ReadOnly,
                denied: true,
                runner_failed: false,
                escalation_available: true,
            })
        );
        assert!(outcome.unwrap().denied);
        // 命令规则放行、原样跑的：没有可据以判断的说法
        let (plain, _) = run(
            &["bash", "-c", "echo 'Operation not permitted' >&2; exit 1"],
            Ok(None),
        )
        .await;
        assert!(!plain.unwrap().sandbox.unwrap().denied);
        // 运行器起不来（工作目录没问题）：运行器失败
        let (missing, outcome) = run(&["ftai-no-such-runner", "--", "true"], seatbelt).await;
        assert_eq!(
            missing.unwrap_err(),
            Failure::Unavailable(runner::unavailable(
                SandboxMode::ReadOnly,
                Some("Error: spawn ftai-no-such-runner ENOENT")
            ))
        );
        assert!(outcome.unwrap().runner_failed);
        // 没有可用的运行器：不起进程，任务输出里是 Node 的写法
        let process = spawn(&sandboxed(&["bash"], Err("no backend".into())));
        assert_eq!(
            process.result().await.unwrap_err(),
            Failure::Unavailable("no backend".into())
        );
        assert_eq!(
            process.sources()[1].read(0).text,
            "subprocess failed before reporting an outcome: SandboxUnavailableError: no backend"
        );
        // 工作目录不存在时直接报目录不存在，而非 misleading 的 `spawn bash ENOENT`
        let missing_dir = spawn(&ShellSpec {
            workdir: "/nonexistent/ftai-shell-workdir".into(),
            ..sandboxed(&["bash", "-c", "true"], seatbelt_ok())
        });
        assert_eq!(
            missing_dir.result().await.unwrap_err(),
            Failure::Spawn(
                "working directory does not exist: /nonexistent/ftai-shell-workdir".into()
            )
        );
    }

    #[cfg(unix)]
    fn seatbelt_ok() -> Result<Option<Runner>, String> {
        Ok(Some(Runner::Seatbelt))
    }
}
