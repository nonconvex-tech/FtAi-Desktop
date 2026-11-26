//! 正式版小程序搬到安装包外再拉起。
//!
//! 为什么：macOS 15.3 判屏幕录制时，会把包在别的应用里的小程序算到外层应用（FtAi Desktop）头上，
//! 辅助功能与输入监控却按小程序自己判。实验里包内任何位置都不行，只有放到包外，三项权限才都记在
//! 小程序自己名下。所以拉起之前，确保用户目录下有一份和安装包里一致的副本，从那份拉起。
//!
//! 规则：
//! - 包外没有，或两份的代码签名摘要（CDHash）不同：先停掉正在跑的旧小程序，再整包复制过去；
//! - 摘要相同：再校验一次包外那份的签名（只改资源文件时 CDHash 不变），过了就不复制、直接从包外拉起，
//!   不过就当成不一致，按上一条重新复制；
//! - 复制失败、复制后签名校验不过：退回从安装包里拉起（屏幕录制仍算在 FtAi Desktop 名下），写警告日志。
//! - 每次复制之前，先清掉上次中途崩溃留下的临时目录。
//!
//! 开发版小程序本来就装在包外（`scripts/dev/dev-computer-use.mjs`），不走这条路。

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

use anyhow::Context as _;

/// 包外副本所在的目录，相对用户主目录；与开发版的 `FtAi Computer Use Dev` 并列。
pub const INSTALL_DIR: &str = "Library/Application Support/FtAi Computer Use";
/// 包外副本的应用包名。
pub const APP_NAME: &str = "FtAi Computer Use.app";
/// 复制用的临时目录的名字前缀（建在包外目录里）。复制前按它清掉上次崩溃留下的，别的名字一概不碰。
const STAGING_PREFIX: &str = ".staging-";

/// 搬到包外要用到的系统操作。真实实现见 [`SystemBundles`]，测试换成假的。
pub trait BundleSystem: Send + Sync {
    /// 应用包的代码签名摘要（CDHash）。没签名或读不出时报错。
    fn digest(&self, app: &Path) -> anyhow::Result<String>;
    /// 校验应用包的签名完整：包内文件没被改过、没有缺。
    fn verify(&self, app: &Path) -> anyhow::Result<()>;
    /// 把整个应用包复制到 `to`（`to` 还不存在，上级目录已建好）。
    fn copy(&self, from: &Path, to: &Path) -> anyhow::Result<()>;
    /// 停掉正在服务 socket 的小程序并等它退出；没有在跑的就什么都不做。
    fn stop_running(&self) -> anyhow::Result<()>;
}

/// 包外副本的位置。只有安装包里的小程序（装在别的应用包里）才要搬；开发版本来就在包外，返回 `None`。
///
/// 看的是「在不在别的应用包里」而不是装在哪个目录：这正是系统把屏幕录制算错人的条件，
/// 打包版放在应用程序目录以外（如走查用的 `dist-package`）时同样要搬。
pub fn outside_target(bundled: &Path, home: Option<&Path>) -> Option<PathBuf> {
    let home = home?;
    let nested = bundled.ancestors().skip(1).any(is_app_bundle);
    nested.then(|| home.join(INSTALL_DIR).join(APP_NAME))
}

fn is_app_bundle(path: &Path) -> bool {
    path.extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("app"))
}

/// 确保 `installed` 是一份与 `bundled` 一致的副本，返回这次要拉起的应用包：包外那份，或者退回包内那份。
///
/// 任何一步失败都退回包内：电脑操控照常可用，只是屏幕录制仍算在 FtAi Desktop 名下。
pub fn ensure_outside_copy(bundled: &Path, installed: &Path, system: &dyn BundleSystem) -> PathBuf {
    match install(bundled, installed, system) {
        Ok(Installed::Current) => installed.to_path_buf(),
        Ok(Installed::Replaced) => {
            tracing::info!(
                "computer-use helper copied out of the app bundle to {}",
                installed.display()
            );
            installed.to_path_buf()
        }
        Err(error) => {
            tracing::warn!(
                "computer-use helper is launched from inside the app bundle, so macOS keeps \
                 attributing screen recording to FtAi Desktop: {error:#}"
            );
            bundled.to_path_buf()
        }
    }
}

enum Installed {
    /// 包外那份已经与安装包里的一致。
    Current,
    /// 刚复制过去、换上了。
    Replaced,
}

fn install(
    bundled: &Path,
    installed: &Path,
    system: &dyn BundleSystem,
) -> anyhow::Result<Installed> {
    // 安装包里的读不出摘要（如本地没签名的构建）就没法判断一致，不复制。
    let wanted = system
        .digest(bundled)
        .context("could not read the signature of the bundled helper")?;
    if installed_is_current(installed, &wanted, system) {
        return Ok(Installed::Current);
    }

    let parent = installed
        .parent()
        .ok_or_else(|| anyhow::anyhow!("{} has no parent directory", installed.display()))?;
    fs::create_dir_all(parent).with_context(|| format!("could not create {}", parent.display()))?;
    remove_stale_staging(parent);
    // 防半截：先复制进同一目录下的临时目录并校验，过了才换上。换上只是同一文件系统内的改名，
    // 拉起的永远是完整的包；中途失败只留下临时目录，下面统一删掉。
    let staging = parent.join(format!("{STAGING_PREFIX}{}", uuid::Uuid::new_v4()));
    fs::create_dir(&staging).with_context(|| format!("could not create {}", staging.display()))?;
    let swapped = stage_and_swap(bundled, installed, &staging, &wanted, system);
    if let Err(error) = fs::remove_dir_all(&staging) {
        tracing::warn!(
            "could not remove the staging directory {}: {error}",
            staging.display()
        );
    }
    swapped.map(|()| Installed::Replaced)
}

/// 包外那份能不能直接用：摘要与安装包里的相同，且签名校验得过。
///
/// 读不出摘要（坏了、被动过）算不一致。摘要相同也要校验：只改包里的资源文件时 CDHash 不变，
/// 单比摘要发现不了；校验不过同样当成不一致，交给调用方重新复制。
fn installed_is_current(installed: &Path, wanted: &str, system: &dyn BundleSystem) -> bool {
    if !installed.exists() || system.digest(installed).ok().as_deref() != Some(wanted) {
        return false;
    }
    match system.verify(installed) {
        Ok(()) => true,
        Err(error) => {
            tracing::warn!(
                "the computer-use helper at {} failed signature verification; copying it again: {error:#}",
                installed.display()
            );
            false
        }
    }
}

/// 清掉包外目录里上次复制到一半崩溃留下的临时目录。清不掉只记警告，不挡这次复制
/// （这次用的是新起的临时目录，和它们不冲突）。
fn remove_stale_staging(parent: &Path) {
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry
            .file_name()
            .to_string_lossy()
            .starts_with(STAGING_PREFIX)
        {
            continue;
        }
        let path = entry.path();
        // 符号链接按文件删（只删链接本身，不跟进去）。
        let removed = if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            fs::remove_dir_all(&path)
        } else {
            fs::remove_file(&path)
        };
        if let Err(error) = removed {
            tracing::warn!(
                "could not remove the leftover staging directory {}: {error}",
                path.display()
            );
        }
    }
}

fn stage_and_swap(
    bundled: &Path,
    installed: &Path,
    staging: &Path,
    wanted: &str,
    system: &dyn BundleSystem,
) -> anyhow::Result<()> {
    let staged = staging.join(APP_NAME);
    system
        .copy(bundled, &staged)
        .context("could not copy the helper out of the app bundle")?;
    system
        .verify(&staged)
        .context("the copied helper failed signature verification")?;
    let copied = system
        .digest(&staged)
        .context("could not read the signature of the copied helper")?;
    anyhow::ensure!(
        copied == wanted,
        "the copied helper does not match the bundled one"
    );

    // 换上之前先停掉正在跑的小程序：它可能是包外那份旧版，也可能是升级前从安装包里起的那个。
    // 不停的话这次连上的还是它（单实例由小程序自己保证，新起的会让给它）。停不掉就不换。
    system
        .stop_running()
        .context("could not stop the running helper")?;

    // 旧的先挪进临时目录（随临时目录一起删），再把新的改名到位；改名失败时把旧的挪回去。
    let previous = staging.join("previous");
    let had_previous = fs::symlink_metadata(installed).is_ok();
    if had_previous {
        fs::rename(installed, &previous)
            .with_context(|| format!("could not move {} aside", installed.display()))?;
    }
    if let Err(error) = fs::rename(&staged, installed) {
        if had_previous {
            let _ = fs::rename(&previous, installed);
        }
        return Err(error)
            .with_context(|| format!("could not move the helper to {}", installed.display()));
    }
    Ok(())
}

/// 从 `codesign -d --verbose=3` 的输出里取 `CDHash=` 那一行的值。
pub fn parse_cdhash(output: &str) -> Option<String> {
    output
        .lines()
        .find_map(|line| line.trim().strip_prefix("CDHash="))
        .map(str::trim)
        .filter(|hash| !hash.is_empty())
        .map(str::to_string)
}

/// 决定这次从哪份应用包拉起小程序。
///
/// 一个插件实例只确认一次（第一次连小程序时，不管 socket 连不连得上）：升级后旧版小程序可能还在跑，
/// 只在「连不上才拉起」时确认的话，这次调用连上的仍是旧版。包外那份运行中被删掉了，就再确认一次。
pub struct Launcher {
    bundled: Option<PathBuf>,
    installed: Option<PathBuf>,
    system: Arc<dyn BundleSystem>,
    /// 确认过的拉起位置。锁住整个确认过程：同时到来的调用等第一个确认完，不各复制一遍。
    settled: tokio::sync::Mutex<Option<PathBuf>>,
}

impl Launcher {
    /// `bundled` 是安装说明给的小程序；`installed` 是包外目标（[`outside_target`]），没有时原样用 `bundled`。
    pub fn new(
        bundled: Option<PathBuf>,
        installed: Option<PathBuf>,
        system: Arc<dyn BundleSystem>,
    ) -> Launcher {
        Launcher {
            bundled,
            installed,
            system,
            settled: tokio::sync::Mutex::new(None),
        }
    }

    /// 这次拉起用的应用包；没有安装说明时为 `None`（只连已经在运行的小程序）。
    pub async fn app(&self) -> Option<PathBuf> {
        let bundled = self.bundled.clone()?;
        let Some(installed) = self.installed.clone() else {
            return Some(bundled);
        };
        let mut settled = self.settled.lock().await;
        if let Some(app) = settled.as_ref().filter(|app| app.exists()) {
            return Some(app.clone());
        }
        // 复制、跑 codesign、等旧进程退出都会阻塞，放到阻塞线程上做。
        let system = self.system.clone();
        let source = bundled.clone();
        let app = tokio::task::spawn_blocking(move || {
            ensure_outside_copy(&source, &installed, system.as_ref())
        })
        .await
        .unwrap_or_else(|error| {
            tracing::warn!("computer-use helper copy did not finish: {error}");
            bundled
        });
        *settled = Some(app.clone());
        Some(app)
    }
}

/// 真实的系统操作：`codesign` 取摘要与校验、`ditto` 复制、信号停进程。
pub struct SystemBundles {
    socket: Option<PathBuf>,
}

impl SystemBundles {
    /// `socket` 是正式版小程序监听的 socket，停旧小程序时据此找到正在服务它的进程。
    pub fn new(socket: Option<PathBuf>) -> SystemBundles {
        SystemBundles { socket }
    }
}

impl BundleSystem for SystemBundles {
    fn digest(&self, app: &Path) -> anyhow::Result<String> {
        // `--verbose=3` 起才列出 CDHash；签名信息写在标准错误里。
        let output = Command::new("/usr/bin/codesign")
            .args(["-d", "--verbose=3"])
            .arg(app)
            .output()
            .context("could not run codesign")?;
        let text = String::from_utf8_lossy(&output.stderr);
        anyhow::ensure!(
            output.status.success(),
            "codesign could not read {}: {}",
            app.display(),
            text.trim()
        );
        parse_cdhash(&text)
            .ok_or_else(|| anyhow::anyhow!("codesign reported no CDHash for {}", app.display()))
    }

    fn verify(&self, app: &Path) -> anyhow::Result<()> {
        let output = Command::new("/usr/bin/codesign")
            .args(["--verify", "--strict"])
            .arg(app)
            .output()
            .context("could not run codesign")?;
        anyhow::ensure!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
        Ok(())
    }

    fn copy(&self, from: &Path, to: &Path) -> anyhow::Result<()> {
        // ditto 是系统复制应用包的工具（符号链接、权限、扩展属性原样保留）。
        let output = Command::new("/usr/bin/ditto")
            .arg(from)
            .arg(to)
            .output()
            .context("could not run ditto")?;
        anyhow::ensure!(
            output.status.success(),
            "ditto failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
        // 去掉隔离标记：安装包里的文件可能还带着下载时的标记，带过去的话系统会把包外那份当成刚下载的应用，
        // 拉起时弹确认框。标记不在签名范围内，去掉后签名照样校验得过（下一步就校验）。
        // 实测 `ditto --noqtn` 仍会把标记带过去，所以复制后单独删。
        let output = Command::new("/usr/bin/xattr")
            .args(["-dr", "com.apple.quarantine"])
            .arg(to)
            .output()
            .context("could not run xattr")?;
        anyhow::ensure!(
            output.status.success(),
            "could not clear the quarantine flag: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
        Ok(())
    }

    fn stop_running(&self) -> anyhow::Result<()> {
        match &self.socket {
            Some(socket) => stop_serving(socket),
            None => Ok(()),
        }
    }
}

/// 停掉正在服务 `socket` 的进程。按 socket 的对端找进程，不按进程名或路径：
/// 停的正是这次会连上的那个，开发版（另一个 socket）与别的进程不会被误停。
#[cfg(target_os = "macos")]
fn stop_serving(socket: &Path) -> anyhow::Result<()> {
    use std::os::unix::net::UnixStream;
    use std::time::Duration;

    /// 发 SIGTERM 后最多等多久：它会删 socket、把改过的 AX 开关关回去再退出。
    /// 取开发脚本 `scripts/dev/dev-computer-use.mjs` 的 3 秒（`STOP_WAIT_MS`，无实测依据）。
    const STOP_WAIT: Duration = Duration::from_secs(3);
    /// 强制结束后再等多久确认它退出：无依据。
    const KILL_WAIT: Duration = Duration::from_secs(1);

    // 连不上就是没有小程序在跑。
    let Ok(stream) = UnixStream::connect(socket) else {
        return Ok(());
    };
    let pid = peer_pid(&stream).ok_or_else(|| {
        anyhow::anyhow!("could not tell which process serves {}", socket.display())
    })?;
    drop(stream);
    // 只发给对端进程本身：0 与负数会发给整个进程组，自己则是没有意义的误判。
    anyhow::ensure!(
        pid > 0 && pid as u32 != std::process::id(),
        "unexpected peer process {pid}"
    );

    // SAFETY: 只给一个确定的进程号发信号。
    unsafe { libc::kill(pid, libc::SIGTERM) };
    if wait_exit(pid, STOP_WAIT) {
        return Ok(());
    }
    tracing::warn!("computer-use helper (pid {pid}) did not exit in time; killing it");
    // SAFETY: 同上。
    unsafe { libc::kill(pid, libc::SIGKILL) };
    anyhow::ensure!(
        wait_exit(pid, KILL_WAIT),
        "computer-use helper (pid {pid}) is still running"
    );
    Ok(())
}

/// 小程序只有 macOS 版，别的平台上没有要停的进程。
#[cfg(not(target_os = "macos"))]
fn stop_serving(_socket: &Path) -> anyhow::Result<()> {
    Ok(())
}

/// 连接对端的进程号（`LOCAL_PEERPID`）。常量取自 XNU 的 `<sys/un.h>`，与小程序的 `peer.rs` 相同。
#[cfg(target_os = "macos")]
fn peer_pid(stream: &std::os::unix::net::UnixStream) -> Option<libc::pid_t> {
    use std::os::fd::AsRawFd;

    const SOL_LOCAL: libc::c_int = 0;
    const LOCAL_PEERPID: libc::c_int = 0x002;
    let mut pid: libc::pid_t = 0;
    let mut length = std::mem::size_of_val(&pid) as libc::socklen_t;
    // SAFETY: fd 来自活动的连接；缓冲区与长度都按 pid_t 的大小给出，内核只会写入这么多。
    let status = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            SOL_LOCAL,
            LOCAL_PEERPID,
            std::ptr::addr_of_mut!(pid).cast(),
            &mut length,
        )
    };
    (status == 0 && pid > 0).then_some(pid)
}

/// 等进程退出，最多 `wait`。轮询间隔 100 毫秒，同开发脚本。
#[cfg(target_os = "macos")]
fn wait_exit(pid: libc::pid_t, wait: std::time::Duration) -> bool {
    let deadline = std::time::Instant::now() + wait;
    loop {
        // kill(pid, 0) 只查不发；进程不在了报 ESRCH。小程序经 `open` 拉起、由 launchd 收尸，不会停在僵尸态。
        // SAFETY: 信号 0 不送达任何信号。
        let gone = unsafe { libc::kill(pid, 0) } != 0
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);
        if gone {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}
