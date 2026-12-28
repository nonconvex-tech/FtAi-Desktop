//! 终端进程：起 shell 的一方（[`Launcher`]）与一个运行中的进程（[`ProcessHandle`]）。
//! 真实实现用 portable-pty（macOS 与 Linux 的伪终端、Windows 的 ConPTY）；测试换成替身。
//!
//! 对应 0.12 的 `subprocess-local` 的 `spawnTerminal`。空闲判断比 0.12 简单：0.12 往 bash、zsh 里注入提示符钩子，
//! 能分辨提示符下打了一半的命令；这里只看前台进程组是不是 shell 自己、shell 有没有子进程（Windows 一律「不确定」，
//! 同 0.12 在 Windows 上的结论，不自动回收）。

use std::io::{Read, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use futures::FutureExt;
use futures::future::BoxFuture;
use parking_lot::Mutex;
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use tokio::sync::{mpsc, oneshot};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActivityState {
    Idle,
    Busy,
    Unknown,
}

/// 一次活动观察：状态与修订号（有过输出或输入就变）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Activity {
    pub state: ActivityState,
    pub revision: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Posix,
    Windows,
}

/// 执行环境：平台与它的默认 shell（Unix 的 `$SHELL`，Windows 的 `%ComSpec%`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellEnvironment {
    pub platform: Platform,
    pub default_shell: Option<String>,
}

/// 找可执行文件的失败：找不到（可以换下一个候选），或其他失败（不换，照实报）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolveError {
    NotFound(String),
    Failed(String),
}

impl ResolveError {
    pub fn message(&self) -> &str {
        match self {
            ResolveError::NotFound(message) | ResolveError::Failed(message) => message,
        }
    }
}

/// 起一个终端进程的请求。环境变量里值为 None 的是删除（不交给 shell）。
#[derive(Debug, Clone)]
pub struct SpawnSpec {
    pub argv: Vec<String>,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub env: Vec<(String, Option<String>)>,
    /// 结束进程时从温和信号到强制结束之间的宽限。
    pub grace: Duration,
}

/// 一个运行中的终端进程。`output` 关闭即输出结束，`Err` 是输出流本身失败；`done` 给出退出码。
pub struct ProcessHandle {
    pub output: mpsc::UnboundedReceiver<Result<Vec<u8>, String>>,
    pub done: BoxFuture<'static, Result<i32, String>>,
    pub control: Arc<dyn ProcessControl>,
}

pub trait ProcessControl: Send + Sync {
    fn write(&self, data: String) -> BoxFuture<'static, Result<(), String>>;
    fn resize(&self, cols: u16, rows: u16) -> BoxFuture<'static, Result<(), String>>;
    /// 结束整组进程（shell 与它起的作业），等它们退出；还活着时报错，可以重试。
    fn terminate(&self) -> BoxFuture<'static, Result<(), String>>;
    fn inspect_activity(&self) -> BoxFuture<'static, Result<Activity, String>>;
}

pub trait Launcher: Send + Sync {
    fn environment(&self) -> BoxFuture<'static, Result<ShellEnvironment, String>>;
    /// 核对可执行文件：带路径的直接核对，只有名字的按 PATH 找；返回完整路径。
    fn resolve_executable(&self, path: String) -> BoxFuture<'static, Result<String, ResolveError>>;
    fn spawn(&self, spec: SpawnSpec) -> BoxFuture<'static, Result<ProcessHandle, String>>;
}

/// 本机的伪终端。
pub struct PtyLauncher;

impl Launcher for PtyLauncher {
    fn environment(&self) -> BoxFuture<'static, Result<ShellEnvironment, String>> {
        let (platform, variable) = if cfg!(windows) {
            (Platform::Windows, "ComSpec")
        } else {
            (Platform::Posix, "SHELL")
        };
        let environment = ShellEnvironment {
            platform,
            default_shell: std::env::var(variable)
                .ok()
                .filter(|value| !value.is_empty()),
        };
        futures::future::ready(Ok(environment)).boxed()
    }

    fn resolve_executable(&self, path: String) -> BoxFuture<'static, Result<String, ResolveError>> {
        async move {
            tokio::task::spawn_blocking(move || find_executable(&path))
                .await
                .map_err(|error| ResolveError::Failed(error.to_string()))?
        }
        .boxed()
    }

    fn spawn(&self, spec: SpawnSpec) -> BoxFuture<'static, Result<ProcessHandle, String>> {
        async move {
            tokio::task::spawn_blocking(move || spawn_pty(spec))
                .await
                .map_err(|error| error.to_string())?
        }
        .boxed()
    }
}

fn is_executable(path: &std::path::Path) -> bool {
    let Ok(info) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        info.is_file() && info.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        info.is_file()
    }
}

fn find_executable(path: &str) -> Result<String, ResolveError> {
    let not_found = || ResolveError::NotFound(format!("executable not found: {path}"));
    if path.contains('/') || path.contains('\\') {
        return if is_executable(std::path::Path::new(path)) {
            Ok(path.to_owned())
        } else {
            Err(not_found())
        };
    }
    let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
    let extensions = executable_extensions(path, cfg!(windows), &pathext);
    let search = std::env::var_os("PATH").unwrap_or_default();
    for directory in std::env::split_paths(&search) {
        for extension in &extensions {
            let candidate = directory.join(format!("{path}{extension}"));
            if is_executable(&candidate) {
                return Ok(candidate.to_string_lossy().into_owned());
            }
        }
    }
    Err(not_found())
}

/// 在 PATH 里找命令名时依次补的扩展名。Windows 上名字不带扩展名时只试 PATHEXT：同一目录里常有给 sh 用的无扩展名脚本
/// （如 Node 的 `npx`），先试原名会选中它、起不来；带点时才先试原名，同 0.12 的 cross-spawn（node-which）。
pub fn executable_extensions(name: &str, windows: bool, pathext: &str) -> Vec<String> {
    if !windows {
        return vec![String::new()];
    }
    let original = name.contains('.').then(String::new);
    original
        .into_iter()
        .chain(
            pathext
                .split(';')
                .filter(|ext| !ext.is_empty())
                .map(str::to_lowercase),
        )
        .collect()
}

/// 一个伪终端进程的控制面。读输出与等退出各在一个线程里，与这里共享退出标记与修订号。
struct PtyControl {
    state: Arc<PtyState>,
}

struct PtyState {
    // 进程退出后需显式释放主端与写入端：Windows ConPTY 在 drop MasterPty 时才调用
    // ClosePseudoConsole，否则 conhost 不会关闭输出管道，读线程与 drained 会永久阻塞。
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    pid: Option<u32>,
    exited: AtomicBool,
    revision: AtomicU64,
    grace: Duration,
}

fn spawn_pty(spec: SpawnSpec) -> Result<ProcessHandle, String> {
    let describe = |error: anyhow::Error| format!("{error:#}");
    let pty = native_pty_system()
        .openpty(PtySize {
            rows: spec.rows,
            cols: spec.cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(describe)?;
    let mut command = CommandBuilder::new(&spec.argv[0]);
    command.args(&spec.argv[1..]);
    command.cwd(&spec.cwd);
    command.env("TERM", "xterm-256color");
    for (name, value) in &spec.env {
        match value {
            Some(value) => command.env(name, value),
            None => command.env_remove(name),
        }
    }
    let mut child = pty.slave.spawn_command(command).map_err(describe)?;
    let tracked = child
        .process_id()
        .map(|pid| ftai_process_guard::track(pid, ftai_process_guard::Scope::Session));
    // 只留子进程那一端：shell 退出后读主端才会结束
    drop(pty.slave);
    let mut reader = pty.master.try_clone_reader().map_err(describe)?;
    let writer = pty.master.take_writer().map_err(describe)?;
    let state = Arc::new(PtyState {
        killer: Mutex::new(child.clone_killer()),
        pid: child.process_id(),
        master: Mutex::new(Some(pty.master)),
        writer: Mutex::new(Some(writer)),
        exited: AtomicBool::new(false),
        revision: AtomicU64::new(0),
        grace: spec.grace,
    });

    let (output, received) = mpsc::unbounded_channel();
    let reading = state.clone();
    std::thread::spawn(move || {
        let mut buffer = vec![0u8; 16 * 1024];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => {
                    reading.revision.fetch_add(1, Ordering::SeqCst);
                    if output.send(Ok(buffer[..read].to_vec())).is_err() {
                        break;
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                // shell 退出后读主端在 Linux 上报 EIO，按输出结束处理
                Err(error) if error.raw_os_error() == Some(5) => break,
                Err(error) => {
                    let _ = output.send(Err(error.to_string()));
                    break;
                }
            }
        }
    });
    let (finished, done) = oneshot::channel();
    let waiting = state.clone();
    std::thread::spawn(move || {
        let outcome = child
            .wait()
            .map(|status| status.exit_code() as i32)
            .map_err(|error| error.to_string());
        waiting.exited.store(true, Ordering::SeqCst);
        drop(tracked);
        let _ = finished.send(outcome);
        // 子进程退出后释放伪终端主端：Windows ConPTY 必须调用 ClosePseudoConsole 才会向读线程
        // 发送 EOF（此时读线程仍在持续读取输出管道，不会因缓冲区满而死锁）；Unix 上 reader 持有
        // 独立 dup 出的句柄，不影响把内核缓冲区里的尾包读完。
        waiting.close_pty();
    });

    Ok(ProcessHandle {
        output: received,
        done: async move {
            done.await
                .map_err(|_| "terminal process wait was lost".to_owned())?
        }
        .boxed(),
        control: Arc::new(PtyControl { state }),
    })
}

impl PtyState {
    /// 幂等地释放伪终端写入端与主端；锁外 drop，避免 Windows `ClosePseudoConsole` 阻塞持锁。
    fn close_pty(&self) {
        let writer = self.writer.lock().take();
        let master = self.master.lock().take();
        drop(writer);
        drop(master);
    }

    /// 异步环境下放到阻塞线程池里释放伪终端主端，避免 `ClosePseudoConsole` 占用 tokio 工作线程。
    async fn close_pty_async(self: &Arc<Self>) {
        let closing = self.clone();
        let _ = tokio::task::spawn_blocking(move || closing.close_pty()).await;
    }

    /// 等进程退出，最多 `grace`。
    async fn wait_exit(&self) -> bool {
        let deadline = tokio::time::Instant::now() + self.grace;
        while !self.exited.load(Ordering::SeqCst) {
            if tokio::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        true
    }

    /// 给 shell 所在会话的全部进程发信号（shell 是会话首进程，会话 id 就是它的 pid）。
    #[cfg(unix)]
    fn signal_session(&self, kill: bool) {
        let Some(pid) = self.pid else {
            return;
        };
        let (number, name) = if kill {
            (libc::SIGKILL, "-KILL")
        } else {
            (libc::SIGHUP, "-HUP")
        };
        // SAFETY: 只是给进程组发信号；进程组已不在时返回错误，忽略
        unsafe {
            libc::killpg(pid as libc::pid_t, number);
        }
        // shell 起的后台作业在别的进程组里，按会话找
        let _ = std::process::Command::new("pkill")
            .args([name, "-s", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }

    #[cfg(unix)]
    fn foreground_state(&self) -> ActivityState {
        let (Some(pid), Some(foreground)) = (
            self.pid,
            self.master
                .lock()
                .as_ref()
                .and_then(|master| master.process_group_leader()),
        ) else {
            return ActivityState::Unknown;
        };
        if foreground != pid as libc::pid_t {
            return ActivityState::Busy;
        }
        // shell 在前台：再看它有没有子进程（后台作业）
        match std::process::Command::new("pgrep")
            .args(["-P", &pid.to_string()])
            .stderr(std::process::Stdio::null())
            .output()
        {
            Ok(output) if output.status.code() == Some(1) => ActivityState::Idle,
            Ok(output) if output.status.success() => ActivityState::Busy,
            _ => ActivityState::Unknown,
        }
    }

    #[cfg(not(unix))]
    fn foreground_state(&self) -> ActivityState {
        ActivityState::Unknown
    }
}

impl ProcessControl for PtyControl {
    fn write(&self, data: String) -> BoxFuture<'static, Result<(), String>> {
        self.state.revision.fetch_add(1, Ordering::SeqCst);
        let result = {
            let mut writer = self.state.writer.lock();
            match writer.as_mut() {
                Some(writer) => writer
                    .write_all(data.as_bytes())
                    .and_then(|()| writer.flush())
                    .map_err(|error| error.to_string()),
                None => Err("terminal input is closed".to_owned()),
            }
        };
        futures::future::ready(result).boxed()
    }

    fn resize(&self, cols: u16, rows: u16) -> BoxFuture<'static, Result<(), String>> {
        let result = {
            let master = self.state.master.lock();
            match master.as_ref() {
                Some(master) => master
                    .resize(PtySize {
                        rows,
                        cols,
                        pixel_width: 0,
                        pixel_height: 0,
                    })
                    .map_err(|error| format!("{error:#}")),
                None => Err("terminal pty is closed".to_owned()),
            }
        };
        futures::future::ready(result).boxed()
    }

    fn terminate(&self) -> BoxFuture<'static, Result<(), String>> {
        let state = self.state.clone();
        async move {
            if state.exited.load(Ordering::SeqCst) {
                state.close_pty_async().await;
                return Ok(());
            }
            #[cfg(unix)]
            {
                state.signal_session(false);
                if state.wait_exit().await {
                    state.close_pty_async().await;
                    return Ok(());
                }
                state.signal_session(true);
            }
            #[cfg(windows)]
            {
                // 连同 shell 起的子进程一起结束
                if let Some(pid) = state.pid {
                    let _ = std::process::Command::new("taskkill")
                        .args(["/PID", &pid.to_string(), "/T", "/F"])
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .status();
                }
            }
            let _ = state.killer.lock().kill();
            if state.wait_exit().await {
                state.close_pty_async().await;
                Ok(())
            } else {
                Err("terminal process range remains alive".to_owned())
            }
        }
        .boxed()
    }

    fn inspect_activity(&self) -> BoxFuture<'static, Result<Activity, String>> {
        let state = self.state.clone();
        async move {
            let revision = state.revision.load(Ordering::SeqCst);
            let activity = if state.exited.load(Ordering::SeqCst) {
                ActivityState::Idle
            } else {
                // 要起 pgrep，放到阻塞线程上
                let inspecting = state.clone();
                tokio::task::spawn_blocking(move || inspecting.foreground_state())
                    .await
                    .unwrap_or(ActivityState::Unknown)
            };
            Ok(Activity {
                state: activity,
                revision,
            })
        }
        .boxed()
    }
}
