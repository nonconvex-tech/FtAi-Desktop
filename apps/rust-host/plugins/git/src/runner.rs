//! 插件（工作区面板与 worktree）唯一的 git 子进程入口，照 0.12 的 `runner.ts`（移植自 0.11 的 `git-utils/workspace/runner.rs`）。
//!
//! 直接起子进程、继承宿主的环境：提交时仓库 hooks 与签名的行为要和用户在命令行里一致。同步执行，调用方放在阻塞线程上。

use std::ffi::{OsStr, OsString};
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use ftai_remote::RemoteError;
use serde_json::json;

/// git 的原始输出。退出码交给调用方按命令语义判断（例如 `diff --no-index` 以 1 表示有差异）。
#[derive(Debug, Clone, Default)]
pub struct GitOutput {
    pub exit_code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

impl GitOutput {
    pub fn succeeded(&self) -> bool {
        self.exit_code == 0
    }

    /// 按 UTF-8 宽松解码；路径或提交说明里的非法字节替换为 U+FFFD，不让整次读取失败。
    pub fn stdout_text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }

    pub fn stderr_text(&self) -> String {
        String::from_utf8_lossy(&self.stderr).into_owned()
    }
}

/// 个别命令需要的偏离默认之处；工作区面板的命令都用默认值。
#[derive(Debug, Clone, Default)]
pub struct RunOptions {
    /// 不执行仓库自己的 hooks。worktree 的建、删、快照与恢复是应用内部的操作，不该触发用户的 post-checkout 等 hooks（同旧版）。
    pub no_hooks: bool,
    /// 不按字面匹配路径：需要 `:(glob)` 这类 pathspec 魔法的命令设上。
    pub pathspec_magic: bool,
    /// 写进 stdin 的内容（补丁、NUL 分隔的路径）；不给时 stdin 置空。
    pub input: Option<Vec<u8>>,
    /// 额外的环境变量（临时 index、提交身份、查找仓库的上界）。
    pub env: Vec<(String, OsString)>,
}

impl RunOptions {
    pub fn env(name: &str, value: impl Into<OsString>) -> RunOptions {
        RunOptions {
            env: vec![(name.to_owned(), value.into())],
            ..RunOptions::default()
        }
    }
}

/// 关掉 hooks 时 `core.hooksPath` 指向的空设备。
const NO_HOOKS: &str = if cfg!(windows) { "NUL" } else { "/dev/null" };

/// 以统一的加固环境执行一条 git 命令。
///
/// - `GIT_OPTIONAL_LOCKS=0`：只读的 status / diff 不去抢 `index.lock`，不干扰用户自己的 git；
/// - `GIT_LITERAL_PATHSPECS=1`：文件名按字面匹配，含 `*`、`:(` 的路径不会被当作通配或 pathspec 魔法；
/// - `LC_ALL=C`：stderr 固定为英文，checkout 冲突等报错才能被稳定解析；
/// - `GIT_TERMINAL_PROMPT=0` 且没有输入时 stdin 置空：任何需要交互的场景直接失败，不会挂住请求；
/// - `core.fsmonitor=false`：仓库配置的 fsmonitor 可以指向任意可执行文件，读状态时不得执行它。
///
/// 仓库自己的 hooks 默认照常执行（提交触发 pre-commit / commit-msg，切分支触发 post-checkout），与命令行一致。
/// 不设超时：提交会跑用户的 hooks，大仓库的 status、patch 也可能很慢（同旧版）。
///
/// 进程起不来（未安装 git、目录已删除）与非零退出同样按失败返回，由调用方给出各自的错误码。
pub fn run_git<I, S>(dir: &Path, args: I, options: &RunOptions) -> GitOutput
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut command = Command::new("git");
    command.args(["-c", "core.fsmonitor=false"]);
    if options.no_hooks {
        command.args(["-c".into(), format!("core.hooksPath={NO_HOOKS}")]);
    }
    command
        .args(args)
        .current_dir(dir)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0");
    for (name, value) in &options.env {
        command.env(name, value);
    }
    if options.pathspec_magic {
        command.env_remove("GIT_LITERAL_PATHSPECS");
    }
    command
        .stdin(if options.input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // 不弹控制台窗口（同 Node 的 windowsHide）
        command.creation_flags(0x0800_0000);
    }
    let failed = GitOutput {
        exit_code: 1,
        ..GitOutput::default()
    };
    let Ok(mut child) = command.spawn() else {
        return failed;
    };
    // 输入另起线程写：补丁可能比管道缓冲大，git 同时在写 stdout，同一线程先写后读会互相等住。
    // git 提前退出时写入会 EPIPE；结果以退出码为准，这里不再另报
    let writer = match (options.input.clone(), child.stdin.take()) {
        (Some(input), Some(mut stdin)) => Some(std::thread::spawn(move || {
            let _ = stdin.write_all(&input);
        })),
        _ => None,
    };
    let output = child.wait_with_output();
    if let Some(writer) = writer {
        let _ = writer.join();
    }
    match output {
        // 被信号终止没有退出码，同样视为失败
        Ok(output) => GitOutput {
            exit_code: output.status.code().unwrap_or(1),
            stdout: output.stdout,
            stderr: output.stderr,
        },
        Err(_) => failed,
    }
}

/// 命令失败时给 git 自己的报错（stderr 优先，其次 stdout），界面原样显示；都为空时界面显示通用失败。
pub fn command_failed(output: &GitOutput) -> RemoteError {
    let stderr = output.stderr_text();
    let stdout = output.stdout_text();
    let detail = match stderr.trim() {
        "" => stdout.trim(),
        stderr => stderr,
    };
    let message = if detail.is_empty() {
        "git command failed"
    } else {
        detail
    };
    RemoteError::new("ftai-git/command-failed", message).with_details(json!({ "detail": detail }))
}

/// diff / patch 只看 stderr（stdout 是部分输出）。
pub fn diff_failed(output: &GitOutput) -> RemoteError {
    let stderr = output.stderr_text();
    let detail = stderr.trim();
    let message = if detail.is_empty() {
        "git diff failed"
    } else {
        detail
    };
    RemoteError::new("ftai-git/command-failed", message).with_details(json!({ "detail": detail }))
}

/// 失败原因里 git 或文件系统的原始报错：带 `detail` 参数的取它，其余取说明。
pub fn error_detail(error: &RemoteError) -> String {
    error
        .details
        .as_ref()
        .and_then(|details| details.get("detail"))
        .and_then(|detail| detail.as_str())
        .map_or_else(|| error.message.clone(), str::to_owned)
}
