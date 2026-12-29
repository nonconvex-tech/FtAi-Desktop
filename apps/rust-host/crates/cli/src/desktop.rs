//! 桌面安装包里的 `ftai`：宿主跟着应用启动、退出，这里不起后台服务。应用开着就经登记连上它，没开就打开应用、等它就绪。
//! 命令行安装包（Linux）没有应用，照旧用后台服务（host.rs、service.rs）。

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::host::{self, Launched};

/// 打开应用后等它就绪的上限：冷启动、读登录 shell、升级后第一次打开要搬数据。
const READY_WAIT: Duration = Duration::from_secs(90);
const POLL: Duration = Duration::from_millis(300);

/// 这份 `ftai` 所在的桌面安装。
#[derive(Debug, PartialEq)]
pub enum Desktop {
    /// 应用的主程序。
    Packaged(PathBuf),
    /// 仓库里的开发版：由 `pnpm dev:electron` 打开，这里不知道怎么起它。
    Dev,
}

/// 命令行安装包与仓库里直接编出来的为 None。
pub fn current() -> Option<&'static Desktop> {
    static CURRENT: OnceLock<Option<Desktop>> = OnceLock::new();
    CURRENT
        .get_or_init(|| {
            let host = host::binary().ok()?;
            let install = std::fs::read(host.with_file_name("ftai-rust-host.json")).ok()?;
            parse(host.parent()?, &serde_json::from_slice(&install).ok()?)
        })
        .as_ref()
}

/// 安装说明见 crates/host/src/install.rs。
fn parse(dir: &Path, install: &Value) -> Option<Desktop> {
    match install["channel"].as_str()? {
        "packaged" => Some(Desktop::Packaged(
            dir.join(install["paths"]["app"].as_str()?),
        )),
        "dev" => Some(Desktop::Dev),
        _ => None,
    }
}

/// 没连上应用。
#[derive(Debug)]
pub enum Unreached {
    /// 开发版没在跑。
    DevNotRunning,
    /// 打不开应用。
    Open(String),
    /// 应用打开了，等到时限还没就绪。
    NotReady,
}

impl std::fmt::Display for Unreached {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Unreached::DevNotRunning => write!(f, "the development app is not running"),
            Unreached::Open(error) => write!(f, "cannot open the app: {error}"),
            Unreached::NotReady => write!(f, "the app did not become ready"),
        }
    }
}

impl std::error::Error for Unreached {}

/// 应用开着就给出它的宿主，没开就打开它。`opening` 在真的要打开时调一次。
pub async fn connect(desktop: &Desktop, opening: impl FnOnce()) -> anyhow::Result<Launched> {
    // 宿主正在启动或退出时答不上，当作还没好，由下面等
    if let Ok(Some(running)) = host::find().await {
        return Ok(running);
    }
    let Desktop::Packaged(app) = desktop else {
        return Err(Unreached::DevNotRunning.into());
    };
    opening();
    open(app)?;
    ready(None).await
}

/// 等应用的宿主就绪。`previous` 是重启之前的宿主，还是它时接着等。
pub async fn ready(previous: Option<u32>) -> anyhow::Result<Launched> {
    let deadline = Instant::now() + READY_WAIT;
    while Instant::now() < deadline {
        match host::find().await {
            Ok(Some(Launched::Ready(endpoint))) if Some(endpoint.pid) == previous => {}
            Ok(Some(launched)) => return Ok(launched),
            Ok(None) | Err(_) => {}
        }
        tokio::time::sleep(POLL).await;
    }
    Err(Unreached::NotReady.into())
}

/// 打开应用，窗口到前面。已经开着的只会切到前面。应用沿用这里的环境（数据目录等要与这条命令看的是同一处），去掉编辑器的终端里
/// 可能带着的 Node 变量：应用自己不认它们，但会传给它起的命令。
fn open(app: &Path) -> Result<(), Unreached> {
    let app = app.canonicalize().unwrap_or_else(|_| app.to_owned());
    let failed = |error: std::io::Error| Unreached::Open(error.to_string());
    // macOS 上主程序在 <应用>.app/Contents/MacOS/ 里；经系统打开，应用不算终端的子进程，关掉终端不影响它
    let mut command = if cfg!(target_os = "macos") {
        let mut open = std::process::Command::new("/usr/bin/open");
        open.arg(app.ancestors().nth(3).unwrap_or(&app));
        open
    } else {
        std::process::Command::new(&app)
    };
    command
        .env_remove("ELECTRON_RUN_AS_NODE")
        .env_remove("NODE_OPTIONS")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null());
    if cfg!(target_os = "macos") {
        let output = command.output().map_err(failed)?;
        if !output.status.success() {
            let error = String::from_utf8_lossy(&output.stderr);
            return Err(Unreached::Open(error.trim().to_owned()));
        }
        return Ok(());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP：不占这个终端，在这里按 Ctrl-C 也不影响应用
        command.creation_flags(0x0000_0008 | 0x0000_0200);
        keep_std_handles();
    }
    command
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(failed)?;
    Ok(())
}

/// 不让应用继承这条命令的标准句柄。Windows 上子进程会带走所有可继承的句柄，给它的标准流设成空也一样；应用留着输出管道的
/// 写端，读这条命令输出的脚本就要等到应用退出。
#[cfg(windows)]
fn keep_std_handles() {
    use windows_sys::Win32::Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation};
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };
    // SAFETY: 只改本进程标准句柄的继承标志，没有的句柄调用失败，忽略
    unsafe {
        for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            SetHandleInformation(GetStdHandle(which), HANDLE_FLAG_INHERIT, 0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_installs_of_the_desktop_app_have_an_app_to_open() {
        let dir = Path::new("/app/binaries");
        let install = |channel: &str| json!({ "channel": channel, "paths": { "app": "FtAi" } });
        assert_eq!(
            parse(dir, &install("packaged")),
            Some(Desktop::Packaged("/app/binaries/FtAi".into()))
        );
        assert_eq!(parse(dir, &install("dev")), Some(Desktop::Dev));
        assert_eq!(parse(dir, &install("cli")), None);
        assert_eq!(parse(dir, &json!({})), None);
    }
}
