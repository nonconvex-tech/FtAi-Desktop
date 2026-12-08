//! 与小程序（`apps/computer-use`）的连接。
//!
//! 传输是本用户临时目录下的 Unix socket，按行分隔的 JSON-RPC 2.0。小程序持有系统权限，
//! 插件经它执行所有 `computer_*` 动作；方法名、参数与错误码都来自 `cu-protocol`。
//!
//! 小程序没起来、socket 断了或调用超时都由这里翻译成 `HelperError`，上层按错误码整理结果；请求走到了哪一步
//! （`Delivery`）也由这里说清，上层据此决定重发会不会把同一个动作做两遍。

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicU64;

use cu_protocol::{Caller, ErrorCode, ErrorData, Method};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::Value;

#[cfg(any(unix, windows))]
use cu_protocol::{Request, Response, RpcError};
#[cfg(any(unix, windows))]
use serde_json::json;
#[cfg(any(unix, windows))]
use std::sync::atomic::Ordering;
#[cfg(any(unix, windows))]
use std::time::Duration;
#[cfg(any(unix, windows))]
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
#[cfg(unix)]
use tokio::net::UnixStream;
#[cfg(unix)]
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};

/// 拉起小程序之后等它把 socket / Named Pipe 建出来：与开发工具 `cu-cli` 一样等 5 秒（无依据，照它的做法）。
#[cfg(any(unix, windows))]
const LAUNCH_WAIT: Duration = Duration::from_secs(5);
/// 拉起之后轮询连接的间隔：同样照 `cu-cli`（100 毫秒）。
#[cfg(any(unix, windows))]
const LAUNCH_POLL: Duration = Duration::from_millis(100);
/// 等一次调用的回复最多多久。小程序自己的请求时限是 10 秒，再留着启动应用与截图的时间，
/// 取 `cu-cli` 的 30 秒（无依据，照它的做法）。
#[cfg(any(unix, windows))]
const REPLY_TIMEOUT: Duration = Duration::from_secs(30);

/// 正式版小程序的 socket 路径：本用户临时目录下的 `ftai-cu.sock`。
///
/// 与小程序自己的算法一致（`confstr(_CS_DARWIN_USER_TEMP_DIR)`），这里用系统自带的 `getconf` 取，
/// 不为一次 `confstr` 引入 libc（`cu-cli` 也是这么做的）。`TMPDIR` 可能被调用方改掉，不用它。
///
/// 开发版小程序监听另一个名字，由宿主给出完整路径（`install::Install::computer_use_socket`），
/// 不经过这里。
#[cfg(unix)]
pub fn default_socket() -> anyhow::Result<PathBuf> {
    let output = std::process::Command::new("/usr/bin/getconf")
        .arg("DARWIN_USER_TEMP_DIR")
        .output()?;
    let directory = String::from_utf8_lossy(&output.stdout).trim().to_string();
    anyhow::ensure!(
        output.status.success() && !directory.is_empty(),
        "could not read the user temporary directory"
    );
    Ok(PathBuf::from(directory).join(cu_protocol::SOCKET_FILE_NAME))
}

/// Windows 正式版小程序的磁盘锚点路径（用于派生 Named Pipe 名称）：`%LOCALAPPDATA%\Temp\ftai-cu.sock`。
#[cfg(windows)]
pub fn default_socket() -> anyhow::Result<PathBuf> {
    let dir = std::env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .map(|base| PathBuf::from(base).join("Temp"))
        .unwrap_or_else(std::env::temp_dir);
    Ok(dir.join(cu_protocol::SOCKET_FILE_NAME))
}

/// 其他平台没有小程序。
#[cfg(not(any(unix, windows)))]
pub fn default_socket() -> anyhow::Result<PathBuf> {
    anyhow::bail!("FtAi Computer Use is only available on macOS and Windows")
}

/// 失败的那次调用，请求走到了哪一步。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Delivery {
    /// 没送到：连不上，或一行没写完连接就断了。没写完的一行小程序不会执行，重发不会多做一次。
    NotSent,
    /// 写出去了，没等到完整的回复连接就断了（一个字节没回、回到一半、回的读不懂都算）：做没做不知道。
    Lost,
    /// 写出去了，等满 30 秒没有回复：小程序那边可能还在排队或正在做。
    TimedOut,
    /// 小程序完整地回了一行：业务错误、参数错误都是。
    Answered,
}

/// 一次调用的失败。`code` 是小程序给的业务错误码；协议层错误或连接问题时为 `None`。
/// `rpc_code` 是线上的 JSON-RPC 错误码，连接问题时也是 `None`。
#[derive(Debug, Clone, PartialEq)]
pub struct HelperError {
    pub code: Option<ErrorCode>,
    pub rpc_code: Option<i64>,
    pub message: String,
    pub data: Option<ErrorData>,
    pub delivery: Delivery,
}

pub struct HelperClient {
    #[cfg_attr(not(any(unix, windows)), allow(dead_code))]
    socket: PathBuf,
    #[cfg_attr(not(any(unix, windows)), allow(dead_code))]
    next_id: Arc<AtomicU64>,
}

#[cfg(unix)]
impl HelperClient {
    /// 连上小程序。socket 不存在或对端不接受时返回错误，由调用方决定是否拉起小程序。
    /// 连上小程序。socket 不存在或对端不接受时拉起 `app`（宿主按安装说明给出），再等 socket 出现；
    /// 没有应用包时只报错，由调用方决定怎么呈现。
    pub fn connect(
        socket: PathBuf,
        app: Option<PathBuf>,
    ) -> BoxFuture<'static, anyhow::Result<HelperClient>> {
        async move {
            if UnixStream::connect(&socket).await.is_ok() {
                return Ok(HelperClient {
                    socket,
                    next_id: Arc::new(AtomicU64::new(1)),
                });
            }
            // 连不上：有应用包就拉起它，再等 socket 出现。
            let Some(app) = app else {
                anyhow::bail!("FtAi Computer Use is not running ({})", socket.display());
            };
            // 经 `open` 起 `.app` 包，不直接执行包里的二进制：系统权限按应用包授予，
            // 直接执行拿不到同一份身份（`cu-cli` 也是这么拉的）。`-n` 让它即便被系统
            // 认为在跑也新起一个，单实例由小程序自己保证。
            let status = std::process::Command::new("/usr/bin/open")
                .args(["-g", "-n"])
                .arg(&app)
                .status()
                .map_err(|error| anyhow::anyhow!("could not start {}: {error}", app.display()))?;
            anyhow::ensure!(
                status.success(),
                "open exited with {status} while starting {}",
                app.display()
            );
            let deadline = tokio::time::Instant::now() + LAUNCH_WAIT;
            loop {
                if UnixStream::connect(&socket).await.is_ok() {
                    return Ok(HelperClient {
                        socket,
                        next_id: Arc::new(AtomicU64::new(1)),
                    });
                }
                if tokio::time::Instant::now() >= deadline {
                    anyhow::bail!(
                        "FtAi Computer Use did not come up in time ({})",
                        socket.display()
                    );
                }
                tokio::time::sleep(LAUNCH_POLL).await;
            }
        }
        .boxed()
    }

    /// 发一次请求并等回复。业务错误按 `HelperError` 带出错误码与 `data`。请求不带是哪个对话。
    pub fn call(
        &self,
        method: Method,
        params: Value,
    ) -> BoxFuture<'static, Result<Value, HelperError>> {
        self.call_from(method, params, None)
    }

    /// 同 [`HelperClient::call`]，请求最外层带上是哪个对话（`caller`）；不给就不带。
    pub fn call_from(
        &self,
        method: Method,
        params: Value,
        caller: Option<Caller>,
    ) -> BoxFuture<'static, Result<Value, HelperError>> {
        let socket = self.socket.clone();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        async move {
            let request = Request {
                caller,
                ..Request::new(json!(id), method, Some(params))
            };
            let mut line = serde_json::to_string(&request)
                .map_err(|error| not_sent(format!("could not encode the request: {error}")))?;
            line.push('\n');

            let stream = UnixStream::connect(&socket).await.map_err(|error| {
                not_sent(format!(
                    "could not connect to FtAi Computer Use ({}): {error}",
                    socket.display()
                ))
            })?;
            // 写端要留到读完回复：tokio 的写半端被丢掉时会只关写端，小程序把只关写端也算断开，轮到这个请求时
            // 不执行、不回复。现在靠它活到这个 async 块结束，不要提前 drop。
            let (reader, mut writer) = stream.into_split();
            writer
                .write_all(line.as_bytes())
                .await
                .map_err(|error| not_sent(format!("could not send the request: {error}")))?;
            // 从这里起请求已经写出去了：之后的失败都不能当成没送到。
            let lost = |message| transport(Delivery::Lost, message);
            let mut reply = String::new();
            // `read_line` 的 future 借用 reader，临时值不能直接塞进它。
            let mut reader = BufReader::new(reader);
            let read = reader.read_line(&mut reply);
            tokio::time::timeout(REPLY_TIMEOUT, read)
                .await
                .map_err(|_| {
                    transport(
                        Delivery::TimedOut,
                        "FtAi Computer Use did not reply in time".to_string(),
                    )
                })?
                .map_err(|error| lost(format!("could not read the reply: {error}")))?;
            if reply.trim_end().is_empty() {
                return Err(lost("FtAi Computer Use closed the connection".to_string()));
            }
            // 回到一半就断了的也在这里读不出来。
            let response: Response = serde_json::from_str(reply.trim_end())
                .map_err(|error| lost(format!("the reply is not valid JSON: {error}")))?;
            if let Some(error) = response.error {
                return Err(answered(error));
            }
            Ok(response.result.unwrap_or(Value::Null))
        }
        .boxed()
    }
}

/// 一次「一次请求、多次回复」的调用（画中画的 `view.stream` / `view.watch`）：一条独占的连接，按行读回复。
///
/// 丢弃它就关掉连接，小程序随之停止取流、释放资源（宿主协议的取消订阅就是丢弃它）。
pub struct HelperStream {
    #[cfg(unix)]
    lines: tokio::io::Lines<BufReader<OwnedReadHalf>>,
    /// 写端要留着：只关读端不会让小程序看到断开。
    #[cfg(unix)]
    _writer: OwnedWriteHalf,
    #[cfg(windows)]
    lines: tokio::io::Lines<
        BufReader<tokio::io::ReadHalf<tokio::net::windows::named_pipe::NamedPipeClient>>,
    >,
    /// Windows Named Pipe 写端同样要保留到整条流丢弃时才一并释放，确保小程序能通过 `PeekNamedPipe` 感知断开。
    #[cfg(windows)]
    _writer: tokio::io::WriteHalf<tokio::net::windows::named_pipe::NamedPipeClient>,
}

#[cfg(unix)]
impl HelperStream {
    /// 下一行回复：`Ok(Some(结果))` 是一行结果；`Err` 是一行业务或协议错误（小程序随后关连接）；
    /// `Ok(None)` 是连接关了（小程序推完结束行，或者崩溃、闲置退出）。
    ///
    /// 不设超时：窗口最小化、不在当前桌面时小程序本来就不推新帧，等多久都正常。
    pub async fn next(&mut self) -> Result<Option<Value>, HelperError> {
        let line = self.lines.next_line().await.map_err(|error| {
            transport(
                Delivery::Lost,
                format!("could not read the stream: {error}"),
            )
        })?;
        let Some(line) = line else {
            return Ok(None);
        };
        let response: Response = serde_json::from_str(line.trim_end()).map_err(|error| {
            transport(
                Delivery::Lost,
                format!("the stream line is not valid JSON: {error}"),
            )
        })?;
        if let Some(error) = response.error {
            return Err(answered(error));
        }
        Ok(Some(response.result.unwrap_or(Value::Null)))
    }
}

#[cfg(unix)]
impl HelperClient {
    /// 开一路多次回复的调用：另开一条连接发请求，之后从 [`HelperStream::next`] 一行一行读。
    pub fn stream(
        &self,
        method: Method,
        params: Value,
    ) -> BoxFuture<'static, Result<HelperStream, HelperError>> {
        let socket = self.socket.clone();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        async move {
            let request = Request::new(json!(id), method, Some(params));
            let mut line = serde_json::to_string(&request)
                .map_err(|error| not_sent(format!("could not encode the request: {error}")))?;
            line.push('\n');
            let stream = UnixStream::connect(&socket).await.map_err(|error| {
                not_sent(format!(
                    "could not connect to the computer-use helper ({}): {error}",
                    socket.display()
                ))
            })?;
            let (reader, mut writer) = stream.into_split();
            writer
                .write_all(line.as_bytes())
                .await
                .map_err(|error| not_sent(format!("could not send the request: {error}")))?;
            Ok(HelperStream {
                lines: BufReader::new(reader).lines(),
                _writer: writer,
            })
        }
        .boxed()
    }
}

#[cfg(windows)]
impl HelperStream {
    /// 读取 Named Pipe 推送的下一行 JSON-RPC 响应（协议语义与 Unix 版本完全一致）。
    pub async fn next(&mut self) -> Result<Option<Value>, HelperError> {
        let line = self.lines.next_line().await.map_err(|error| {
            transport(
                Delivery::Lost,
                format!("could not read the stream: {error}"),
            )
        })?;
        let Some(line) = line else {
            return Ok(None);
        };
        let response: Response = serde_json::from_str(line.trim_end()).map_err(|error| {
            transport(
                Delivery::Lost,
                format!("the stream line is not valid JSON: {error}"),
            )
        })?;
        if let Some(error) = response.error {
            return Err(answered(error));
        }
        Ok(Some(response.result.unwrap_or(Value::Null)))
    }
}

#[cfg(windows)]
impl HelperClient {
    /// Windows 经独占 Named Pipe 连接开启 `view.stream` / `view.watch` 持续推送。
    pub fn stream(
        &self,
        method: Method,
        params: Value,
    ) -> BoxFuture<'static, Result<HelperStream, HelperError>> {
        let socket = self.socket.clone();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        async move {
            let pipe_name = cu_protocol::windows_pipe_name(&socket);
            let request = Request::new(json!(id), method, Some(params));
            let mut line = serde_json::to_string(&request)
                .map_err(|error| not_sent(format!("could not encode the request: {error}")))?;
            line.push('\n');

            let client = open_named_pipe(&pipe_name).await.map_err(|error| {
                not_sent(format!(
                    "could not connect to the computer-use helper ({pipe_name}): {error}"
                ))
            })?;
            let (reader, mut writer) = tokio::io::split(client);
            writer
                .write_all(line.as_bytes())
                .await
                .map_err(|error| not_sent(format!("could not send the request: {error}")))?;
            writer
                .flush()
                .await
                .map_err(|error| not_sent(format!("could not flush the request: {error}")))?;
            Ok(HelperStream {
                lines: BufReader::new(reader).lines(),
                _writer: writer,
            })
        }
        .boxed()
    }
}

#[cfg(not(any(unix, windows)))]
impl HelperStream {
    pub async fn next(&mut self) -> Result<Option<Value>, HelperError> {
        Ok(None)
    }
}

#[cfg(not(any(unix, windows)))]
impl HelperClient {
    pub fn stream(
        &self,
        _method: Method,
        _params: Value,
    ) -> BoxFuture<'static, Result<HelperStream, HelperError>> {
        async move {
            Err(not_sent(
                "the computer-use helper is only available on macOS and Windows".to_string(),
            ))
        }
        .boxed()
    }
}

/// 没拿到回复的失败：没有错误码，只有走到了哪一步。
pub(crate) fn transport(delivery: Delivery, message: String) -> HelperError {
    HelperError {
        code: None,
        rpc_code: None,
        message,
        data: None,
        delivery,
    }
}

/// 请求没送到小程序。
pub(crate) fn not_sent(message: String) -> HelperError {
    transport(Delivery::NotSent, message)
}

/// 小程序回的一行错误。
#[cfg(any(unix, windows))]
fn answered(error: RpcError) -> HelperError {
    HelperError {
        code: error.business_code(),
        rpc_code: Some(error.code),
        message: error.message,
        data: error.data,
        delivery: Delivery::Answered,
    }
}

/// Windows：经 Named Pipe 连上并调用 `ftai-computer-use.exe`。
#[cfg(windows)]
impl HelperClient {
    pub fn connect(
        socket: PathBuf,
        app: Option<PathBuf>,
    ) -> BoxFuture<'static, anyhow::Result<HelperClient>> {
        async move {
            let pipe_name = cu_protocol::windows_pipe_name(&socket);
            if open_named_pipe(&pipe_name).await.is_ok() {
                return Ok(HelperClient {
                    socket,
                    next_id: Arc::new(AtomicU64::new(1)),
                });
            }
            let Some(app) = app else {
                anyhow::bail!("FtAi Computer Use is not running ({pipe_name})");
            };
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            std::process::Command::new(&app)
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(|error| anyhow::anyhow!("could not start {}: {error}", app.display()))?;

            let deadline = tokio::time::Instant::now() + LAUNCH_WAIT;
            loop {
                if open_named_pipe(&pipe_name).await.is_ok() {
                    return Ok(HelperClient {
                        socket,
                        next_id: Arc::new(AtomicU64::new(1)),
                    });
                }
                if tokio::time::Instant::now() >= deadline {
                    anyhow::bail!("FtAi Computer Use did not come up in time ({pipe_name})");
                }
                tokio::time::sleep(LAUNCH_POLL).await;
            }
        }
        .boxed()
    }

    pub fn call(
        &self,
        method: Method,
        params: Value,
    ) -> BoxFuture<'static, Result<Value, HelperError>> {
        self.call_from(method, params, None)
    }

    /// 同 [`HelperClient::call`]，请求最外层带上是哪个对话（`caller`）；不给就不带。
    pub fn call_from(
        &self,
        method: Method,
        params: Value,
        caller: Option<Caller>,
    ) -> BoxFuture<'static, Result<Value, HelperError>> {
        let socket = self.socket.clone();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        async move {
            let pipe_name = cu_protocol::windows_pipe_name(&socket);
            let request = Request {
                caller,
                ..Request::new(json!(id), method, Some(params))
            };
            let mut line = serde_json::to_string(&request)
                .map_err(|error| not_sent(format!("could not encode the request: {error}")))?;
            line.push('\n');

            let client = open_named_pipe(&pipe_name).await.map_err(|error| {
                not_sent(format!(
                    "could not connect to FtAi Computer Use ({pipe_name}): {error}"
                ))
            })?;
            // 写端保留到读完回复：提前释放会让服务端通过 PeekNamedPipe 判定客户端断开而放弃执行。
            let (reader, mut writer) = tokio::io::split(client);
            writer
                .write_all(line.as_bytes())
                .await
                .map_err(|error| not_sent(format!("could not send the request: {error}")))?;
            writer
                .flush()
                .await
                .map_err(|error| not_sent(format!("could not flush the request: {error}")))?;
            // 从这里起请求已完整写出：之后的断连与超时都不能归为未送达。
            let lost = |message| transport(Delivery::Lost, message);
            let mut reply = String::new();
            let mut reader = BufReader::new(reader);
            let read = reader.read_line(&mut reply);
            tokio::time::timeout(REPLY_TIMEOUT, read)
                .await
                .map_err(|_| {
                    transport(
                        Delivery::TimedOut,
                        "FtAi Computer Use did not reply in time".to_string(),
                    )
                })?
                .map_err(|error| lost(format!("could not read the reply: {error}")))?;
            if reply.trim_end().is_empty() {
                return Err(lost("FtAi Computer Use closed the connection".to_string()));
            }
            let response: Response = serde_json::from_str(reply.trim_end())
                .map_err(|error| lost(format!("the reply is not valid JSON: {error}")))?;
            if let Some(error) = response.error {
                return Err(answered(error));
            }
            Ok(response.result.unwrap_or(Value::Null))
        }
        .boxed()
    }
}

#[cfg(windows)]
async fn open_named_pipe(
    pipe_name: &str,
) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    const ERROR_PIPE_BUSY: i32 = 231;
    let deadline = tokio::time::Instant::now() + Duration::from_millis(500);
    loop {
        match tokio::net::windows::named_pipe::ClientOptions::new().open(pipe_name) {
            Ok(client) => return Ok(client),
            Err(err) if err.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                if tokio::time::Instant::now() >= deadline {
                    return Err(err);
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Err(err) => return Err(err),
        }
    }
}

/// 其他不支持的平台。
#[cfg(not(any(unix, windows)))]
impl HelperClient {
    pub fn connect(
        _socket: PathBuf,
        _app: Option<PathBuf>,
    ) -> BoxFuture<'static, anyhow::Result<HelperClient>> {
        async move { anyhow::bail!("FtAi Computer Use is only available on macOS and Windows") }
            .boxed()
    }

    pub fn call(
        &self,
        method: Method,
        params: Value,
    ) -> BoxFuture<'static, Result<Value, HelperError>> {
        self.call_from(method, params, None)
    }

    pub fn call_from(
        &self,
        _method: Method,
        _params: Value,
        _caller: Option<Caller>,
    ) -> BoxFuture<'static, Result<Value, HelperError>> {
        async move {
            Err(not_sent(
                "FtAi Computer Use is only available on macOS and Windows".to_string(),
            ))
        }
        .boxed()
    }
}
