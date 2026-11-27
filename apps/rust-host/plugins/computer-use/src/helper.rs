//! 与小程序（`apps/computer-use`）的连接。
//!
//! 传输是本用户临时目录下的 Unix socket，按行分隔的 JSON-RPC 2.0。小程序持有系统权限，
//! 插件经它执行所有 `computer_*` 动作；方法名、参数与错误码都来自 `cu-protocol`。
//!
//! 小程序没起来、socket 断了或调用超时都由这里翻译成 `HelperError`，上层按错误码整理结果。

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicU64;

use cu_protocol::{ErrorCode, ErrorData, Method};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::Value;

#[cfg(unix)]
use cu_protocol::{Request, Response};
#[cfg(unix)]
use serde_json::json;
/// 传输与超时只对 Unix socket 有意义：小程序只有 macOS 版，别的平台的实现见文件末尾。
#[cfg(unix)]
use std::sync::atomic::Ordering;
#[cfg(unix)]
use std::time::Duration;
#[cfg(unix)]
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
#[cfg(unix)]
use tokio::net::UnixStream;
#[cfg(unix)]
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};

/// 拉起小程序之后等它把 socket 建出来：与开发工具 `cu-cli` 一样等 5 秒（无依据，照它的做法）。
#[cfg(unix)]
const LAUNCH_WAIT: Duration = Duration::from_secs(5);
/// 拉起之后轮询 socket 的间隔：同样照 `cu-cli`（100 毫秒）。
#[cfg(unix)]
const LAUNCH_POLL: Duration = Duration::from_millis(100);
/// 等一次调用的回复最多多久。小程序自己的请求时限是 10 秒，再留着启动应用与截图的时间，
/// 取 `cu-cli` 的 30 秒（无依据，照它的做法）。
#[cfg(unix)]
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

/// 非 unix 上没有小程序，也就没有 socket。运行时的 `platform_supported` 只在 macOS 14 以上
/// 注册工具，正常走不到这里；留着同名函数是为了让插件的其余代码照常编译。
#[cfg(not(unix))]
pub fn default_socket() -> anyhow::Result<PathBuf> {
    anyhow::bail!("FtAi Computer Use is only available on macOS")
}

/// 一次调用的失败。`code` 是小程序给的业务错误码；协议层错误或连接问题时为 `None`。
///
/// `rpc_code` 是线上的 JSON-RPC 错误码：连接问题与小程序自己出错时也是 `None`，
/// 调用方据此区分「可以重连一次」的传输失败与参数错误（`-32602`）这类不该重试的错。
#[derive(Debug, Clone, PartialEq)]
pub struct HelperError {
    pub code: Option<ErrorCode>,
    pub rpc_code: Option<i64>,
    pub message: String,
    pub data: Option<ErrorData>,
}

pub struct HelperClient {
    // 非 unix 上这个结构体只作为类型存在（`connect` 直接返回错误），字段不会被读到。
    #[cfg_attr(not(unix), allow(dead_code))]
    socket: PathBuf,
    #[cfg_attr(not(unix), allow(dead_code))]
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

    /// 发一次请求并等回复。业务错误按 `HelperError` 带出错误码与 `data`。
    pub fn call(
        &self,
        method: Method,
        params: Value,
    ) -> BoxFuture<'static, Result<Value, HelperError>> {
        let socket = self.socket.clone();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        async move {
            let request = Request::new(json!(id), method, Some(params));
            let mut line = serde_json::to_string(&request)
                .map_err(|error| internal(format!("could not encode the request: {error}")))?;
            line.push('\n');

            let stream = UnixStream::connect(&socket).await.map_err(|error| {
                internal(format!(
                    "could not connect to FtAi Computer Use ({}): {error}",
                    socket.display()
                ))
            })?;
            let (reader, mut writer) = stream.into_split();
            writer
                .write_all(line.as_bytes())
                .await
                .map_err(|error| internal(format!("could not send the request: {error}")))?;
            let mut reply = String::new();
            // `read_line` 的 future 借用 reader，临时值不能直接塞进它。
            let mut reader = BufReader::new(reader);
            let read = reader.read_line(&mut reply);
            tokio::time::timeout(REPLY_TIMEOUT, read)
                .await
                .map_err(|_| internal("FtAi Computer Use did not reply in time".to_string()))?
                .map_err(|error| internal(format!("could not read the reply: {error}")))?;
            if reply.trim_end().is_empty() {
                return Err(internal(
                    "FtAi Computer Use closed the connection".to_string(),
                ));
            }
            let response: Response = serde_json::from_str(reply.trim_end())
                .map_err(|error| internal(format!("the reply is not valid JSON: {error}")))?;
            if let Some(error) = response.error {
                let code = error.business_code();
                return Err(HelperError {
                    code,
                    rpc_code: Some(error.code),
                    message: error.message,
                    data: error.data,
                });
            }
            Ok(response.result.unwrap_or(Value::Null))
        }
        .boxed()
    }
}

/// 一次「一次请求、多次回复」的调用（画中画的 `view.stream`）：一条独占的连接，按行读回复。
///
/// 丢弃它就关掉连接，小程序随之停止取流、释放资源（宿主协议的取消订阅就是丢弃它）。
pub struct HelperStream {
    #[cfg(unix)]
    lines: tokio::io::Lines<BufReader<OwnedReadHalf>>,
    /// 写端要留着：只关读端不会让小程序看到断开。
    #[cfg(unix)]
    _writer: OwnedWriteHalf,
}

#[cfg(unix)]
impl HelperStream {
    /// 下一行回复：`Ok(Some(结果))` 是一行结果；`Err` 是一行业务或协议错误（小程序随后关连接）；
    /// `Ok(None)` 是连接关了（小程序推完结束行，或者崩溃、闲置退出）。
    ///
    /// 不设超时：窗口最小化、不在当前桌面时小程序本来就不推新帧，等多久都正常。
    pub async fn next(&mut self) -> Result<Option<Value>, HelperError> {
        let line = self
            .lines
            .next_line()
            .await
            .map_err(|error| internal(format!("could not read the stream: {error}")))?;
        let Some(line) = line else {
            return Ok(None);
        };
        let response: Response = serde_json::from_str(line.trim_end())
            .map_err(|error| internal(format!("the stream line is not valid JSON: {error}")))?;
        if let Some(error) = response.error {
            return Err(HelperError {
                code: error.business_code(),
                rpc_code: Some(error.code),
                message: error.message,
                data: error.data,
            });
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
                .map_err(|error| internal(format!("could not encode the request: {error}")))?;
            line.push('\n');
            let stream = UnixStream::connect(&socket).await.map_err(|error| {
                internal(format!(
                    "could not connect to the computer-use helper ({}): {error}",
                    socket.display()
                ))
            })?;
            let (reader, mut writer) = stream.into_split();
            writer
                .write_all(line.as_bytes())
                .await
                .map_err(|error| internal(format!("could not send the request: {error}")))?;
            Ok(HelperStream {
                lines: BufReader::new(reader).lines(),
                _writer: writer,
            })
        }
        .boxed()
    }
}

#[cfg(not(unix))]
impl HelperStream {
    pub async fn next(&mut self) -> Result<Option<Value>, HelperError> {
        Ok(None)
    }
}

#[cfg(not(unix))]
impl HelperClient {
    pub fn stream(
        &self,
        _method: Method,
        _params: Value,
    ) -> BoxFuture<'static, Result<HelperStream, HelperError>> {
        async move {
            Err(internal(
                "the computer-use helper is only available on macOS".to_string(),
            ))
        }
        .boxed()
    }
}

fn internal(message: String) -> HelperError {
    HelperError {
        code: None,
        rpc_code: None,
        message,
        data: None,
    }
}

/// 非 unix 平台没有小程序（它只有 macOS 版）。这里给同名的方法只为让插件在 Windows 上照常编译：
/// 运行时的 `platform_supported` 只在 macOS 14 以上注册工具，工具走不到这两个方法。
#[cfg(not(unix))]
impl HelperClient {
    pub fn connect(
        _socket: PathBuf,
        _app: Option<PathBuf>,
    ) -> BoxFuture<'static, anyhow::Result<HelperClient>> {
        async move { anyhow::bail!("FtAi Computer Use is only available on macOS") }.boxed()
    }

    pub fn call(
        &self,
        _method: Method,
        _params: Value,
    ) -> BoxFuture<'static, Result<Value, HelperError>> {
        async move {
            Err(internal(
                "FtAi Computer Use is only available on macOS".to_string(),
            ))
        }
        .boxed()
    }
}
