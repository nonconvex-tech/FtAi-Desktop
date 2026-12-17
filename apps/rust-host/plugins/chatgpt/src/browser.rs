//! 交给默认浏览器的只有带随机路径的本机入口。禁止将 OAuth URL、令牌或用户输入放上命令行。
use std::process::Stdio;

use crate::Issue;

pub(super) async fn launch(start_url: String) -> Result<(), Issue> {
    #[cfg(target_os = "macos")]
    let mut open = tokio::process::Command::new("/usr/bin/open");
    #[cfg(windows)]
    let mut open = {
        let root = std::env::var_os("SystemRoot").ok_or(Issue::Browser)?;
        let system = std::path::PathBuf::from(root).join("System32");
        let mut open = tokio::process::Command::new(system.join("rundll32.exe"));
        open.arg(system.join("url.dll,FileProtocolHandler"))
            .creation_flags(0x08000000);
        open
    };
    #[cfg(not(any(target_os = "macos", windows)))]
    let mut open = tokio::process::Command::new("xdg-open");
    let status = open
        .arg(start_url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .map_err(|_| Issue::Browser)?;
    if status.success() {
        Ok(())
    } else {
        Err(Issue::Browser)
    }
}
