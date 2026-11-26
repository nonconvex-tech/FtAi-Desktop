//! 选 shell 与核对可执行文件，同 0.12 的 `shells.ts`。
//!
//! 0.12 的派生改动照旧：Windows 的默认 shell 依次找 PowerShell 7、Windows PowerShell，都没有才用 cmd；
//! cmd 启动时把代码页切到 UTF-8。

use std::collections::HashSet;

use crate::process::{Launcher, Platform, ResolveError};
use crate::types::TerminalShell;

/// Windows 上找 PowerShell 的安装目录（取宿主进程的 `ProgramFiles`、`SystemRoot`，空的按缺省值）。
#[derive(Debug, Clone, Default)]
pub struct WindowsDirs {
    pub program_files: Option<String>,
    pub system_root: Option<String>,
}

impl WindowsDirs {
    pub fn from_env() -> WindowsDirs {
        let read = |name| {
            std::env::var(name)
                .ok()
                .filter(|value: &String| !value.is_empty())
        };
        WindowsDirs {
            program_files: read("ProgramFiles"),
            system_root: read("SystemRoot"),
        }
    }
}

/// 配置的 shell，或执行环境的默认 shell；默认的解析不了就报错，不换别的。
pub async fn resolve_shell(
    launcher: &dyn Launcher,
    configured: Option<&TerminalShell>,
    windows: &WindowsDirs,
) -> Result<TerminalShell, ResolveError> {
    let shell = match configured {
        Some(shell) => shell.clone(),
        None => {
            let environment = launcher.environment().await.map_err(ResolveError::Failed)?;
            match environment.platform {
                Platform::Windows => {
                    windows_default_shell(launcher, environment.default_shell, windows).await?
                }
                Platform::Posix => {
                    profile(environment.default_shell.as_deref().unwrap_or("/bin/sh"))
                }
            }
        }
    };
    let path = launcher.resolve_executable(shell.path.clone()).await?;
    Ok(TerminalShell { path, ..shell })
}

/// Windows 上 0.12 默认用 `%ComSpec%`（cmd），改为与旧版终端一致：先找 PowerShell 7，再找 Windows PowerShell。
/// 只按固定安装路径找，不经 PATH：PATH 上的 `pwsh.exe` 可能是 Microsoft Store 的应用执行别名存根，启动时报拒绝访问。
async fn windows_default_shell(
    launcher: &dyn Launcher,
    com_spec: Option<String>,
    windows: &WindowsDirs,
) -> Result<TerminalShell, ResolveError> {
    let program_files = windows
        .program_files
        .as_deref()
        .unwrap_or("C:\\Program Files");
    let system_root = windows.system_root.as_deref().unwrap_or("C:\\Windows");
    for candidate in [
        format!(
            "{}\\PowerShell\\7\\pwsh.exe",
            program_files.trim_end_matches('\\')
        ),
        format!(
            "{}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
            system_root.trim_end_matches('\\')
        ),
    ] {
        match launcher.resolve_executable(candidate.clone()).await {
            Ok(_) => return Ok(profile(&candidate)),
            Err(ResolveError::NotFound(_)) => {}
            Err(error) => return Err(error),
        }
    }
    Ok(profile(com_spec.as_deref().unwrap_or("cmd.exe")))
}

/// 按可执行文件名给出交互参数：cmd 切 UTF-8 代码页（默认代码页下中文输出会乱码，同旧版终端），PowerShell 不打横幅，其余 `-i`。
pub fn profile(path: &str) -> TerminalShell {
    let args: Vec<String> = match shell_kind(path).as_str() {
        "cmd" => vec!["/K".into(), "chcp 65001 > nul".into()],
        "pwsh" | "powershell" => vec!["-NoLogo".into()],
        _ => vec!["-i".into()],
    };
    TerminalShell {
        path: path.to_owned(),
        name: executable_name(path).to_owned(),
        args,
    }
}

fn executable_name(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

/// 去掉 `.exe`、不分大小写的可执行文件名，用来去重。
fn shell_kind(path: &str) -> String {
    let name = executable_name(path).to_lowercase();
    name.strip_suffix(".exe").map(str::to_owned).unwrap_or(name)
}

/// 列出装着的 shell：配置的或默认的在前，之后是找得到的候选；同一个可执行文件名只留最先的一个
/// （合并了 /usr 的系统上 PATH 可能经另一个目录找到默认 shell）。找不到的候选跳过，其他失败照实报。
pub async fn discover_shells(
    launcher: &dyn Launcher,
    configured: Option<&TerminalShell>,
    candidates: &[String],
    windows: &WindowsDirs,
) -> Result<Vec<TerminalShell>, ResolveError> {
    let preferred = resolve_shell(launcher, configured, windows).await?;
    let mut found = vec![preferred];
    for candidate in candidates {
        match resolve_shell(launcher, Some(&profile(candidate)), windows).await {
            Ok(shell) => found.push(shell),
            Err(ResolveError::NotFound(_)) => {}
            Err(error) => return Err(error),
        }
    }
    let mut seen = HashSet::new();
    Ok(found
        .into_iter()
        .filter(|shell| seen.insert(shell_kind(&shell.path)))
        .collect())
}
