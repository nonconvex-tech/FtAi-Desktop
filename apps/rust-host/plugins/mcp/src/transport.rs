//! 按服务器配置建 MCP 传输，同 0.12 的 transport.ts：
//!
//! - stdio：环境按旧版的白名单（environment.rs）；`cwd` 没填时用主目录（打包后宿主的工作目录不可预期）。子进程不进沙箱（同旧版）。
//!   起进程之前先按子进程的 PATH 找到命令、确认工作目录存在（[`resolve_command`]），找不到时这次连接直接失败；找到的完整路径
//!   交给 spawn，Windows 上 `.cmd` / `.bat`（如 `npx`）也能起（0.12 的 SDK 用 cross-spawn）。
//! - stdio 子进程的 stderr 照旧转写到宿主的 stderr，同时留下末尾一段：服务器起来就退出时只看得到「连接关闭」，真正的原因在
//!   它自己的 stderr 里。
//! - streamable HTTP：固定请求头（令牌变量、`http_headers`、`env_http_headers`），存有 OAuth 令牌时带上它、被拒时换一个
//!   （见 authorized.rs）；经出网插件的客户端出网（见 http.rs）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use http::{HeaderName, HeaderValue};
use parking_lot::Mutex;
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use rmcp::transport::{StreamableHttpClientTransport, TokioChildProcess};
use tokio::io::AsyncReadExt;

use crate::authorized::{AuthorizedHttp, TokenSource};
use crate::config::{HttpTransport, StdioTransport};
use crate::environment::{Environment, http_headers, lookup, stdio_environment};
use crate::http::{ClientSource, NetworkHttp};

/// 启动失败时随原因带上的 stderr 长度上限：够看清报错，又不至于把整段日志塞给界面。
const STDERR_TAIL_CHARS: usize = 2000;

/// stdio 子进程 stderr 的末尾一段（去掉首尾空白），没有输出时为空串。
#[derive(Clone)]
pub struct StderrTail {
    text: Arc<Mutex<String>>,
    /// stderr 读到了结尾（子进程退出）。
    closed: Arc<tokio::sync::watch::Sender<bool>>,
}

impl Default for StderrTail {
    fn default() -> StderrTail {
        StderrTail {
            text: Arc::default(),
            closed: Arc::new(tokio::sync::watch::channel(false).0),
        }
    }
}

impl StderrTail {
    pub fn text(&self) -> String {
        self.text.lock().trim().to_owned()
    }

    /// 先等 stderr 读到结尾（最多 `within`）再取末尾一段：起来就退出的服务器，握手先报「连接关闭」时它最后写的报错
    /// 可能还在管道里没读到。还在运行的进程等满 `within`，只发生在连接失败时。
    pub async fn settled_text(&self, within: Duration) -> String {
        let mut closed = self.closed.subscribe();
        let _ = tokio::time::timeout(within, closed.wait_for(|closed| *closed)).await;
        self.text()
    }

    fn push(&self, chunk: &str) {
        let mut tail = self.text.lock();
        tail.push_str(chunk);
        let extra = tail.chars().count().saturating_sub(STDERR_TAIL_CHARS);
        if extra > 0 {
            let cut = tail
                .char_indices()
                .nth(extra)
                .map_or(tail.len(), |(index, _)| index);
            tail.drain(..cut);
        }
    }
}

fn is_executable(path: &Path, windows: bool) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    // Windows 没有执行位，存在即可（扩展名由 PATHEXT 决定）
    #[cfg(unix)]
    if !windows {
        use std::os::unix::fs::PermissionsExt;
        return metadata.permissions().mode() & 0o111 != 0;
    }
    let _ = windows;
    true
}

/// 起进程之前按 spawn 的规则找到命令：命令含路径分隔符时相对工作目录，否则按子进程环境的 PATH 逐个目录找，Windows 上按
/// PATHEXT 补扩展名。返回找到的完整路径；工作目录不存在或找不到命令时报错（说明同 0.12）。
pub fn resolve_command(
    command: &str,
    env: &Environment,
    cwd: &Path,
    windows: bool,
) -> anyhow::Result<PathBuf> {
    if !cwd.is_dir() {
        anyhow::bail!("working directory \"{}\" does not exist", cwd.display());
    }
    let pathext = lookup(env, "PATHEXT", windows)
        .map(|(_, value)| value)
        .unwrap_or(".COM;.EXE;.BAT;.CMD");
    let extensions = command_extensions(command, windows, pathext);
    let has_separator = command.contains('/') || (windows && command.contains('\\'));
    let direct = has_separator || Path::new(command).is_absolute();
    let directories: Vec<PathBuf> = if direct {
        vec![cwd.to_path_buf()]
    } else {
        let path = lookup(env, "PATH", windows)
            .map(|(_, value)| value)
            .unwrap_or("");
        let separator = if windows { ';' } else { ':' };
        path.split(separator)
            .filter(|directory| !directory.is_empty())
            .map(PathBuf::from)
            .collect()
    };
    for directory in directories {
        let base = cwd.join(directory).join(command);
        for extension in &extensions {
            let mut candidate = base.clone().into_os_string();
            candidate.push(extension);
            let candidate = PathBuf::from(candidate);
            if is_executable(&candidate, windows) {
                return Ok(candidate);
            }
        }
    }
    let suffix = if direct { "" } else { " on PATH" };
    anyhow::bail!("command \"{command}\" was not found{suffix}")
}

/// 依次给命令名补的扩展名。Windows 上命令名本身不带扩展名时只试 PATHEXT：Node 的安装目录里有给 sh 用的无扩展名 `npx`，
/// 先试原名会选中它，起进程报 os error 193。名字带点时才先试原名，同 0.12 的 cross-spawn（node-which）；node-which 看整个
/// 命令串，这里只看最后一段，目录名里的点不算。
fn command_extensions<'a>(command: &str, windows: bool, pathext: &'a str) -> Vec<&'a str> {
    if !windows {
        return vec![""];
    }
    let name = command.rsplit(['/', '\\']).next().unwrap_or(command);
    let original = name.contains('.').then_some("");
    original
        .into_iter()
        .chain(pathext.split(';').filter(|extension| !extension.is_empty()))
        .collect()
}

/// 起 stdio 服务器的子进程。stderr 一直读走（管道写满会卡住子进程），转写到宿主的 stderr 并留下末尾一段。
pub fn spawn_stdio(
    transport: &StdioTransport,
    env: &Environment,
    home: &Path,
) -> anyhow::Result<(TokioChildProcess, StderrTail)> {
    let windows = cfg!(windows);
    let environment = stdio_environment(transport, env, windows);
    let cwd = transport
        .cwd
        .as_deref()
        .map_or_else(|| home.to_path_buf(), PathBuf::from);
    let program = resolve_command(&transport.command, &environment, &cwd, windows)?;
    let mut command = tokio::process::Command::new(program);
    command
        .args(&transport.args)
        .env_clear()
        .envs(&environment)
        .current_dir(&cwd);
    let (process, stderr) = TokioChildProcess::builder(command)
        .stderr(Stdio::piped())
        .spawn()?;
    if let Some(pid) = process.id() {
        ftai_process_guard::adopt(pid);
    }
    let tail = StderrTail::default();
    if let Some(mut stderr) = stderr {
        let collected = tail.clone();
        tokio::spawn(async move {
            let mut buffer = [0u8; 4096];
            while let Ok(read) = stderr.read(&mut buffer).await {
                if read == 0 {
                    break;
                }
                use std::io::Write;
                let _ = std::io::stderr().write_all(&buffer[..read]);
                collected.push(&String::from_utf8_lossy(&buffer[..read]));
            }
            collected.closed.send_replace(true);
        });
    }
    Ok((process, tail))
}

/// 建 streamable HTTP 传输。`auth` 是存下的 OAuth 令牌（authorized.rs）：有它时请求头里的 Authorization 让给它（同 0.12 的 SDK
/// 由认证提供方覆盖）。令牌变量没设或为空时报错。
pub fn http_transport(
    server: &str,
    transport: &HttpTransport,
    env: &Environment,
    auth: Option<Arc<TokenSource>>,
    client: ClientSource,
) -> anyhow::Result<StreamableHttpClientTransport<AuthorizedHttp>> {
    let mut headers = HashMap::new();
    for (name, value) in http_headers(server, transport, env, cfg!(windows))? {
        if auth.is_some() && name.eq_ignore_ascii_case("authorization") {
            continue;
        }
        headers.insert(
            HeaderName::try_from(name.as_str())?,
            HeaderValue::try_from(value.as_str())?,
        );
    }
    let config = StreamableHttpClientTransportConfig::with_uri(transport.url.as_str())
        .custom_headers(headers);
    Ok(StreamableHttpClientTransport::with_client(
        AuthorizedHttp::new(NetworkHttp::new(client), auth),
        config,
    ))
}
