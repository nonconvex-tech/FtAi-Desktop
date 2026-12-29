//! `ftai upgrade`：用官网的安装脚本把这份安装升级到最新版本。下载、解包与原子地换掉文件只在安装脚本里写一份（官网仓库
//! ft-ai-desktop-site 的 `src/cli/install.sh`），这里只确认这份安装能升级，再把它交给脚本：
//! `sh install.sh --upgrade --dir <这份安装的目录>`。已是最新时脚本不下载；换掉文件后，在跑的后台服务等跑着的对话结束后
//! 自己退出，`ftai serve` 常驻的随即以新版本拉起（宿主的 daemon.rs 按可执行文件认这份安装）。
//!
//! 命令行工具本身不带 TLS（宿主协议只在本机回环上），所以下载交给系统的 curl 或 wget，与安装时一样。

use std::path::Path;
use std::process::ExitCode;

use crate::messages::{Lang, Text};

/// 官网上的安装脚本，每次发版随官网重新部署，带着最新的版本号。
const INSTALL_SCRIPT: &str = "https://ftai.chat/desktop/install.sh";

/// 取安装脚本、交给它的那段 shell：取不到时以 [`DOWNLOAD_FAILED`] 退出，没有下载工具时以 [`NO_DOWNLOADER`] 退出，
/// 否则是安装脚本自己的退出码。
const RUNNER: &str = r#"set -u
url=$1
shift
tmp=$(mktemp "${TMPDIR:-/tmp}/ftai-upgrade.XXXXXX") || exit 91
trap 'rm -f "$tmp"' EXIT
if command -v curl >/dev/null 2>&1; then
  curl -fsSL --retry 3 -o "$tmp" "$url" || exit 91
elif command -v wget >/dev/null 2>&1; then
  wget -q -O "$tmp" "$url" || exit 91
else
  exit 92
fi
sh "$tmp" "$@"
"#;
const DOWNLOAD_FAILED: i32 = 91;
const NO_DOWNLOADER: i32 = 92;

pub fn upgrade(text: Text, lang: Lang, version: &str) -> anyhow::Result<ExitCode> {
    // 桌面安装包里的 ftai 随桌面端更新；从源码编出来的没有安装说明，也不是安装脚本装的
    if crate::desktop::current().is_some() || !cfg!(target_os = "linux") {
        eprintln!("{}", text.upgrade_desktop());
        return Ok(ExitCode::FAILURE);
    }
    if version == "dev" {
        eprintln!("{}", text.upgrade_dev());
        return Ok(ExitCode::FAILURE);
    }
    let host = crate::host::binary()?;
    let dir = host.parent().unwrap_or(Path::new("/"));
    if !writable(dir) {
        eprintln!("{}", text.upgrade_not_writable(dir));
        return Ok(ExitCode::FAILURE);
    }
    let status = std::process::Command::new("sh")
        .arg("-c")
        .arg(RUNNER)
        .arg("sh")
        .arg(INSTALL_SCRIPT)
        .arg("--upgrade")
        .arg("--dir")
        .arg(dir)
        // 安装脚本的文案跟着这次 ftai 用的语言
        .env(crate::prefs::LANG_VARIABLE, lang.code())
        .status()?;
    Ok(match status.code() {
        Some(0) => ExitCode::SUCCESS,
        Some(DOWNLOAD_FAILED) => {
            eprintln!("{}", text.upgrade_download_failed(INSTALL_SCRIPT));
            ExitCode::FAILURE
        }
        Some(NO_DOWNLOADER) => {
            eprintln!("{}", text.upgrade_no_downloader());
            ExitCode::FAILURE
        }
        // 安装脚本自己说了哪里不对
        Some(code) => ExitCode::from(u8::try_from(code).unwrap_or(1)),
        None => ExitCode::FAILURE,
    })
}

/// 这个用户能不能改安装目录：装在 /opt/ftai 的是 root 装的，别的用户换不了里面的文件。
#[cfg(unix)]
fn writable(dir: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(path) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: path 是以 NUL 结尾的有效 C 字符串，access 只读它
    unsafe { libc::access(path.as_ptr(), libc::W_OK) == 0 }
}

#[cfg(not(unix))]
fn writable(_dir: &Path) -> bool {
    false
}
