//! 命令沙箱的运行器：0.12 的 `sandbox-local` 的 macOS Seatbelt 与 Linux bwrap，加上 0.12 FtAi sandbox 插件（runners.ts）追加的
//! 三项限制。启动参数逐字节照搬，单测拿 0.12 代码生成的样本逐字节比（tests/sandbox-argv.json）。
//!
//! - 选运行器：macOS 只有 Seatbelt，不探测；Linux 探测一次 bwrap（用只读配置跑 `true`，5 秒为限），能用就用。Linux 上
//!   `sandbox-local` 的第二候选 Landlock 表达不了断网，0.12 的插件选到它也报不可用，所以不移植。其他平台（Windows）没有运行器。
//!   都没有时报沙箱不可用，绝不在沙箱外执行。探测的结论（[`availability`]）也决定命令工具的形态：没有可用的运行器时，
//!   模型的命令工具不进沙箱、每条先经批准（crate::shell，同 Windows 的 pwsh），宿主协议的 `host.status` 报给客户端。
//! - 追加的限制：受限的两种模式都断网；只读时挡住主目录里工作区以外的读取；工作区可写时 `.git`、`.agents`、`.ftai`
//!   只读（范围见 [`super::scope`]）。Seatbelt 在同一份配置末尾追加规则（后出现的优先）；bwrap 开头加 `--unshare-net`，
//!   挂载加在 `--` 之前。
//! - 被拒识别与运行器失败（0.12 的 DENIAL_SIGNATURES、RUNNER_FAILURE_RULES）：命令非零退出、stderr 里有这个运行器的被拒说法
//!   时算被沙箱拒绝；stderr 里有运行器自己的报错行（`bwrap: `、`sandbox-exec: `）时算运行器失败，命令没有跑。

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use super::scope::{self, Homes, ReadScope};
use super::{Policy, canonical_path, writable_roots};
use crate::permissions::SandboxMode;

/// 命令沙箱在这台机器上的状况（宿主启动后探测一次，不变）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Availability {
    /// 有能用的运行器。
    Ready(Runner),
    /// Linux 上找不到 bwrap。
    Missing,
    /// Linux 上有 bwrap 但跑不起来：多见于容器里，或系统限制了非特权用户命名空间。
    Unusable,
    /// 这个平台没有命令沙箱（Windows）。
    Unsupported,
}

impl Availability {
    pub fn runner(self) -> Option<Runner> {
        match self {
            Availability::Ready(runner) => Some(runner),
            _ => None,
        }
    }

    /// 宿主协议上的写法（`host.status` 的 `commandSandbox`）。
    pub fn as_str(self) -> &'static str {
        match self {
            Availability::Ready(_) => "ready",
            Availability::Missing => "missing",
            Availability::Unusable => "unusable",
            Availability::Unsupported => "unsupported",
        }
    }
}

/// 运行器。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Runner {
    Seatbelt,
    Bwrap,
}

impl Runner {
    /// 起运行器的程序（按 PATH 找，同 0.12）。
    pub fn program(self) -> &'static str {
        match self {
            Runner::Seatbelt => "sandbox-exec",
            Runner::Bwrap => "bwrap",
        }
    }

    /// 被沙箱拒绝的操作在 stderr 里的说法（不分大小写）。
    /// bwrap 使用 `--unshare-net` 断网，补充常见网络/DNS 失败提示，使 Linux 下的网络拒绝也能正确标出并走提权提示。
    pub fn denial_signatures(self) -> &'static [&'static str] {
        match self {
            Runner::Seatbelt => &["operation not permitted"],
            Runner::Bwrap => &[
                "read-only file system",
                "network is unreachable",
                "network unreachable",
                "temporary failure in name resolution",
                "could not resolve host",
                "name or service not known",
            ],
        }
    }

    /// 运行器自己报错时 stderr 行里的前缀（不分大小写）。
    pub fn failure_signatures(self) -> &'static [&'static str] {
        match self {
            Runner::Seatbelt => &["sandbox-exec: "],
            Runner::Bwrap => &["bwrap: "],
        }
    }
}

/// 在 0.12 宿主的文件写入策略之外追加的限制（runners.ts 的 Restrictions）。断网在受限的两种模式下都有，不单列。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Restrictions {
    /// 只读模式下主目录的读取范围；没有时不限制读取。
    pub home_read: Option<ReadScope>,
    /// 工作区可写模式下保持只读的路径。
    pub protected: Vec<PathBuf>,
}

impl Restrictions {
    /// 一次受限执行要追加的限制（index.ts 的 restrictionsFor）。会做文件系统调用。
    pub fn of(policy: &Policy, homes: &Homes) -> Restrictions {
        match policy.mode {
            SandboxMode::WorkspaceWrite => Restrictions {
                home_read: None,
                protected: scope::protected_paths(&policy.workspace_root),
            },
            _ => Restrictions {
                home_read: scope::read_scope(&policy.workspace_root, homes),
                protected: Vec::new(),
            },
        }
    }
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// 路径写成 SBPL 的字符串字面量。
fn sbpl_string(path: &Path) -> String {
    format!(
        "\"{}\"",
        text(path).replace('\\', "\\\\").replace('"', "\\\"")
    )
}

fn subpaths(kind: &str, paths: &[PathBuf]) -> String {
    paths
        .iter()
        .map(|path| format!("({kind} {})", sbpl_string(path)))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Seatbelt 的启动参数：0.12 宿主的配置（写入只放行 `/dev/null` 与可写根）后面接上追加的规则，再接 `--` 与命令。
pub fn seatbelt_argv(
    command: &[String],
    roots: &[PathBuf],
    restrictions: &Restrictions,
) -> Vec<String> {
    let mut forms = vec![
        "(version 1)".to_owned(),
        "(allow default)".to_owned(),
        "(deny file-write*)".to_owned(),
        format!(
            "(allow file-write* (literal {}))",
            sbpl_string(Path::new("/dev/null"))
        ),
    ];
    if !roots.is_empty() {
        forms.push(format!(
            "(allow file-write* {})",
            subpaths("subpath", roots)
        ));
    }
    // 连 DNS 查询所用的本地套接字一起禁止，同旧版断网
    forms.push("(deny network*)".to_owned());
    if let Some(scope) = &restrictions.home_read {
        forms.push(format!(
            "(deny file-read* (subpath {}))",
            sbpl_string(&scope.home)
        ));
        if !scope.allowed.is_empty() {
            forms.push(format!(
                "(allow file-read* {})",
                subpaths("subpath", &scope.allowed)
            ));
            // 放行根的各级上层只给元数据：解析真实路径时要逐级 lstat，列目录内容仍被挡住
            forms.push(format!(
                "(allow file-read-metadata {})",
                subpaths("path-ancestors", &scope.allowed)
            ));
        }
    }
    if !restrictions.protected.is_empty() {
        // 同时写 literal 与 subpath，挡住对保护目录本身的首次创建（如 `mkdir .ftai`）
        let denied: Vec<String> = restrictions
            .protected
            .iter()
            .flat_map(|path| {
                [
                    format!("(literal {})", sbpl_string(path)),
                    format!("(subpath {})", sbpl_string(path)),
                ]
            })
            .collect();
        forms.push(format!("(deny file-write* {})", denied.join(" ")));
    }
    let mut argv = vec![
        Runner::Seatbelt.program().to_owned(),
        "-p".to_owned(),
        forms.join(" "),
        "--".to_owned(),
    ];
    argv.extend(command.iter().cloned());
    argv
}

/// 0.12 宿主的 bwrap 配置：根只读、独立的 /dev 与 /proc 与进程号空间；工作区可写时 `/tmp` 换成空的 tmpfs、工作区可写挂回。
fn bwrap_profile(mode: SandboxMode, workspace_root: &Path) -> Vec<String> {
    let mut args: Vec<String> = [
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--unshare-pid",
        "--proc",
        "/proc",
        "--die-with-parent",
    ]
    .map(str::to_owned)
    .into();
    if mode == SandboxMode::WorkspaceWrite {
        let root = text(workspace_root);
        args.extend([
            "--tmpfs".into(),
            "/tmp".into(),
            "--bind".into(),
            root.clone(),
            root,
        ]);
    }
    args
}

/// bwrap 的启动参数：开头断网，0.12 宿主的配置后面接上追加的挂载，再接 `--` 与命令。`workspace_root` 是规范路径。
pub fn bwrap_argv(
    command: &[String],
    mode: SandboxMode,
    workspace_root: &Path,
    restrictions: &Restrictions,
) -> Vec<String> {
    let mut argv = vec![
        Runner::Bwrap.program().to_owned(),
        "--unshare-net".to_owned(),
    ];
    argv.extend(bwrap_profile(mode, workspace_root));
    if let Some(scope) = &restrictions.home_read {
        // 空的 tmpfs 盖住主目录，放行的根只读挂回来，最后把这层 tmpfs 也改成只读
        let home = text(&scope.home);
        argv.extend(["--tmpfs".to_owned(), home.clone()]);
        for root in &scope.allowed {
            argv.extend(["--ro-bind-try".to_owned(), text(root), text(root)]);
        }
        argv.extend(["--remount-ro".to_owned(), home]);
    }
    // bwrap 只能挂已存在的路径，不存在的保护目录挡不住首次创建（同 0.12）
    for path in &restrictions.protected {
        argv.extend(["--ro-bind-try".to_owned(), text(path), text(path)]);
    }
    argv.push("--".to_owned());
    argv.extend(command.iter().cloned());
    argv
}

/// 沙箱不可用的说明（0.12 的 `sandbox` 的 SandboxUnavailableError），错误码 `SANDBOX_UNAVAILABLE`。模型的命令工具与插件的
/// 受限执行共用，只讲这个平台上缺的是什么，不给做法：怎么申请由各自的调用方说。
pub fn unavailable(mode: SandboxMode, detail: Option<&str>) -> String {
    let missing = if cfg!(target_os = "macos") {
        "sandbox-exec is not usable"
    } else if cfg!(target_os = "linux") {
        "bubblewrap (bwrap) is not usable"
    } else {
        "commands cannot run in a sandbox on this platform"
    };
    let mut message = format!(
        "The command did not run: sandbox mode \"{}\" is required, but {missing} on this machine.",
        mode.as_str()
    );
    if let Some(detail) = detail {
        message.push_str(&format!(" Runner failure: {detail}"));
    }
    message
}

/// 包好的一条命令。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Confined {
    pub argv: Vec<String>,
    pub runner: Runner,
}

/// 把 `command`（`bash -c <命令>`）包进这个平台的运行器，策略不能是完全访问。没有可用的运行器时是不可用的说明。会做
/// 文件系统调用，第一次还要探测，在阻塞任务里用。
pub fn confine(command: &[String], policy: &Policy, homes: &Homes) -> Result<Confined, String> {
    debug_assert_ne!(policy.mode, SandboxMode::DangerFullAccess);
    let Some(runner) = availability().runner() else {
        return Err(unavailable(policy.mode, None));
    };
    let restrictions = Restrictions::of(policy, homes);
    let argv = match runner {
        Runner::Seatbelt => seatbelt_argv(command, &writable_roots(policy), &restrictions),
        Runner::Bwrap => bwrap_argv(
            command,
            policy.mode,
            &canonical_path(&policy.workspace_root),
            &restrictions,
        ),
    };
    Ok(Confined { argv, runner })
}

/// 这个平台的命令沙箱，探测一次后缓存（0.12 的 chainVerdict）。Linux 上第一次调用要探测（最多 5 秒），在阻塞任务里用；
/// 之后装上 bwrap 要重启宿主才认。
pub fn availability() -> Availability {
    static AVAILABILITY: OnceLock<Availability> = OnceLock::new();
    *AVAILABILITY.get_or_init(|| {
        if cfg!(target_os = "macos") {
            Availability::Ready(Runner::Seatbelt)
        } else if cfg!(target_os = "linux") {
            let availability = probe_bwrap();
            tracing::info!("command sandbox: {}", availability.as_str());
            availability
        } else {
            Availability::Unsupported
        }
    })
}

/// 用只读配置跑一次 `true`，退出码 0 才算 bwrap 能用（0.12 的 defaultProbeBwrap）。PATH 里找不到程序是没装，其余失败是装了
/// 用不了。先自己在 PATH 里找，不靠起进程的报错分辨：有的环境（如模拟别的架构的容器）里找不到程序时进程照样起来、以 127
/// 退出，会被当成装了用不了。
fn probe_bwrap() -> Availability {
    if !in_path(Runner::Bwrap.program(), std::env::var_os("PATH").as_deref()) {
        return Availability::Missing;
    }
    let mut args = bwrap_profile(SandboxMode::ReadOnly, Path::new("/"));
    args.extend(["--".to_owned(), "true".to_owned()]);
    let mut child = match std::process::Command::new(Runner::Bwrap.program())
        .args(&args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Availability::Missing;
        }
        Err(_) => return Availability::Unusable,
    };
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Availability::Ready(Runner::Bwrap),
            Ok(Some(_)) => return Availability::Unusable,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Availability::Unusable;
            }
        }
    }
}

/// `PATH` 的某个目录里有没有叫 `program` 的文件（起进程时按 PATH 找的那一个）。
fn in_path(program: &str, path: Option<&std::ffi::OsStr>) -> bool {
    path.is_some_and(|path| std::env::split_paths(path).any(|dir| dir.join(program).is_file()))
}

/// 运行器自己失败时 stderr 里那一行（0.12 的 `sandbox` 的 classifyRunnerFailure）：只看非零退出，按行找运行器的报错前缀。
pub fn runner_failure(exit_code: Option<i32>, stderr: &str, signatures: &[&str]) -> Option<String> {
    if matches!(exit_code, None | Some(0)) || signatures.is_empty() {
        return None;
    }
    stderr
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .find(|line| {
            let lowered = line.to_lowercase();
            signatures
                .iter()
                .any(|signature| lowered.contains(&signature.to_lowercase()))
        })
        .map(str::to_owned)
}

/// 被沙箱拒绝（0.12 的 `sandbox` 的 matchesSignature）：非零退出且 stderr 里有被拒的说法。
pub fn denied(exit_code: Option<i32>, stderr: &str, signatures: &[&str]) -> bool {
    if matches!(exit_code, None | Some(0)) {
        return false;
    }
    let lowered = stderr.to_lowercase();
    signatures
        .iter()
        .any(|signature| lowered.contains(&signature.to_lowercase()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn paths(value: &Value) -> Vec<PathBuf> {
        value
            .as_array()
            .unwrap()
            .iter()
            .map(|path| PathBuf::from(path.as_str().unwrap()))
            .collect()
    }

    /// 与 0.12 逐字节比：样本由 0.12 的 `FtaiSandbox.confine`（`sandbox-local` 加插件的改写）在一组真实目录上生成，连同它
    /// 算出的可写根、读取范围与保护目录；这里把同样的输入交给 Rust 的拼法，启动参数要逐字节相同。生成方法见样本里的说明。
    #[test]
    fn argv_matches_0_12_byte_for_byte() {
        let samples: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/sandbox-argv.json")).unwrap();
        let cases = samples["cases"].as_array().unwrap();
        assert!(cases.len() >= 40, "{} cases", cases.len());
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let command: Vec<String> = case["command"]
                .as_array()
                .unwrap()
                .iter()
                .map(|arg| arg.as_str().unwrap().to_owned())
                .collect();
            let mode = SandboxMode::parse(case["mode"].as_str().unwrap());
            let inputs = &case["inputs"];
            let restrictions = Restrictions {
                home_read: inputs["homeRead"].as_object().map(|scope| ReadScope {
                    home: PathBuf::from(scope["home"].as_str().unwrap()),
                    allowed: paths(&scope["allowed"]),
                }),
                protected: paths(&inputs["protectedPaths"]),
            };
            let argv = match case["runner"].as_str().unwrap() {
                "seatbelt" => {
                    seatbelt_argv(&command, &paths(&inputs["writableRoots"]), &restrictions)
                }
                _ => bwrap_argv(
                    &command,
                    mode,
                    Path::new(inputs["workspaceRoot"].as_str().unwrap()),
                    &restrictions,
                ),
            };
            let expected: Vec<String> = case["argv"]
                .as_array()
                .unwrap()
                .iter()
                .map(|arg| arg.as_str().unwrap().to_owned())
                .collect();
            assert_eq!(argv, expected, "{name}");
        }
    }

    /// 按 PATH 的各个目录找程序文件；目录不在、PATH 没设时是找不到。
    #[test]
    fn programs_are_looked_up_in_path() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("bwrap"), "").unwrap();
        let path = std::env::join_paths([Path::new("/no/such/dir"), dir.path()]).unwrap();
        assert!(in_path("bwrap", Some(&path)));
        assert!(!in_path("sandbox-exec", Some(&path)));
        assert!(!in_path("bwrap", None));
    }

    #[test]
    fn failures_and_denials_follow_0_12() {
        let bwrap = Runner::Bwrap;
        assert_eq!(
            runner_failure(
                Some(1),
                "noise\r\nbwrap: Can't mount proc\n",
                bwrap.failure_signatures()
            ),
            Some("bwrap: Can't mount proc".into())
        );
        assert_eq!(
            runner_failure(Some(0), "bwrap: x", bwrap.failure_signatures()),
            None
        );
        assert_eq!(runner_failure(Some(1), "bwrap: x", &[]), None);
        assert!(denied(
            Some(1),
            "touch: x: Operation not permitted",
            Runner::Seatbelt.denial_signatures()
        ));
        assert!(!denied(
            Some(0),
            "Operation not permitted",
            Runner::Seatbelt.denial_signatures()
        ));
        assert!(!denied(
            None,
            "Read-only file system",
            bwrap.denial_signatures()
        ));
        assert!(denied(
            Some(7),
            "curl: (7) Failed to connect to 1.1.1.1 port 80: Network unreachable",
            bwrap.denial_signatures()
        ));
        assert!(denied(
            Some(6),
            "curl: (6) Could not resolve host: example.com",
            bwrap.denial_signatures()
        ));
        assert!(denied(
            Some(1),
            "socket.gaierror: [Errno -3] Temporary failure in name resolution",
            bwrap.denial_signatures()
        ));
        assert!(!denied(
            Some(1),
            "cat: /secret: Permission denied",
            bwrap.denial_signatures()
        ));
        // 只讲这个平台缺的那一个，不列别的平台
        let message = unavailable(SandboxMode::ReadOnly, Some("bwrap: x"));
        assert!(
            message.starts_with(
                "The command did not run: sandbox mode \"read-only\" is required, but "
            )
        );
        assert!(message.ends_with(" on this machine. Runner failure: bwrap: x"));
        assert_eq!(
            message.contains("sandbox-exec"),
            cfg!(target_os = "macos"),
            "{message}"
        );
        assert_eq!(message.contains("bwrap)"), cfg!(target_os = "linux"));
    }
}
