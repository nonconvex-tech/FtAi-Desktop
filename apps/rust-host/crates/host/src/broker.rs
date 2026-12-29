//! 桌面端主进程与它起的宿主（`--managed`）之间的通道，主进程侧在 `apps/electron/main/host/engine-process.ts`。走宿主的 stdin 与
//! stdout，每行一条 JSON，只有父子两端，不需要令牌：
//!
//! ```text
//! { "event": <名字>, "params": … }              通知
//! { "id": 1, "method": <名字>, "params": … }    请求，对方以同一个 id 应答
//! { "id": 1, "result": … } 或 { "id": 1, "error": { "message": …, "code": <稳定错误码，可以没有> } }
//! ```
//!
//! 顺序：宿主先发 `hello` 报自己的版本，主进程核对后答 `welcome`，不能一起工作时答 `refuse`，宿主随即退出；之后宿主认领数据目录、
//! 启动，就绪时发 `ready`。主进程请它退出时发 `shutdown`。**stdin 读到结尾说明主进程不在了**，不论它是怎么没的，宿主随即收尾
//! 退出，不留下没人管的进程。
//!
//! 标准流在最开始就换掉（[`connect`]）：通道的两端只有本模块拿着，宿主自己与它起的子进程往 stdout 写、从 stdin 读都碰不到它。

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use ftai_plugin_host::runtime::{RuntimeSpawner, Spawn};
use futures::FutureExt;
use futures::future::BoxFuture;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use crate::safe_mode::Feature;

/// 本通道与页面取宿主地址的约定，主进程只跟同一版的宿主一起工作（engine-process.ts 的 `SHELL_API_VERSION`）。改了消息的形状或
/// 顺序就加一。
pub const SHELL_API_VERSION: u32 = 4;
/// 宿主协议（`crates/remote`）的版本。
pub const ENGINE_PROTOCOL_VERSION: u32 = 1;
/// 数据目录的格式版本。
pub const DATA_SCHEMA_VERSION: u32 = 1;

/// 一帧的上限。
const MAX_FRAME: u64 = 4 * 1024 * 1024;

/// 宿主 → 主进程的通知。
#[derive(Serialize)]
#[serde(
    tag = "event",
    content = "params",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event<'a> {
    /// 第一条消息。
    Hello {
        shell_api_version: u32,
        engine_protocol_version: u32,
        data_schema_version: u32,
        /// 安装说明里的应用版本：应用在运行中被换成另一版时，主进程据此发现两边不是一套。
        app_version: Option<&'a str>,
        safe_mode: bool,
    },
    /// 数据目录还被上一个宿主占着，正在等它退出。它已经撤了登记时说不出是谁，没有 `pid`。
    Waiting {
        pid: Option<u32>,
        version: Option<&'a str>,
    },
    /// 另一份安装在用这个数据目录，没动它；宿主随即退出。
    Occupied {
        pid: u32,
        executable: &'a str,
        version: Option<&'a str>,
    },
    /// 等了很久，占着数据目录的后台服务还没退出，也没能强行结束它；宿主随即退出。
    Busy { message: &'a str },
    /// 宿主协议已在 `url` 上就绪（带令牌）。`ticket` 是应用页面的票据：带着它、又来自应用页面的连接才有桌面端的权限。令牌也写在
    /// 登记里给同机的命令行用，票据只在这里给。`disabled` 是安全模式下停用的功能，正常启动时为空。
    Ready {
        url: &'a str,
        ticket: &'a str,
        disabled: &'a [Feature],
    },
    /// 插件都启动完了。
    Started,
    /// 有人请宿主退出（`--stop`、确认改用另一份安装）或重启（`ftai restart`）。宿主跟着主进程，由主进程退出整个应用，
    /// 重启时退出后再打开。
    StopRequested { restart: bool },
    /// 立即强行结束一个插件运行时进程（`runtime.start` 起的）；已经退出的不用管。
    RuntimeStop { id: u64 },
    /// 启动失败，宿主随即退出。
    Fatal {
        message: &'a str,
        diagnostic: &'a str,
    },
}

/// 主进程 → 宿主的通知。
#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(
    tag = "event",
    content = "params",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Command {
    Welcome {},
    /// 不能一起工作，如版本对不上。
    Refuse {},
    Shutdown {
        mode: ShutdownMode,
        /// `graceful` 时最多等在跑的轮次多久。
        #[serde(default)]
        deadline_ms: u64,
    },
    /// 一个插件运行时进程写到标准输出、标准错误的一段，base64。
    RuntimeOutput {
        id: u64,
        data: String,
    },
    /// 一个插件运行时进程退出了，它的输出都已经转来。
    RuntimeExited {
        id: u64,
        code: i32,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ShutdownMode {
    /// 等在跑的轮次跑完再退出。
    Graceful,
    /// 立即中止在跑的轮次，下次打开对话时补记为中断。
    Abort,
}

/// 对请求的应答。
#[derive(Deserialize)]
struct Reply {
    id: u64,
    #[serde(default)]
    result: Value,
    error: Option<ReplyError>,
}

#[derive(Deserialize)]
struct ReplyError {
    message: String,
    #[serde(default)]
    code: Option<String>,
}

/// 主进程答复的失败，`code` 是它给的稳定错误码。
#[derive(Debug)]
pub struct RequestError {
    pub code: Option<String>,
    message: String,
}

impl std::fmt::Display for RequestError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for RequestError {}

type Waiter = oneshot::Sender<Result<Value, ReplyError>>;

struct Channel {
    out: Mutex<File>,
    next: AtomicU64,
    /// 等应答的请求；通道断开后为 None，之后的请求直接失败。
    pending: Mutex<Option<HashMap<u64, Waiter>>>,
}

static CHANNEL: OnceLock<Channel> = OnceLock::new();

/// 主进程发来的通知。
pub struct Commands(mpsc::UnboundedReceiver<Command>);

impl Commands {
    /// 下一条；主进程不在了时为 None。
    pub async fn next(&mut self) -> Option<Command> {
        self.0.recv().await
    }

    /// 启动途中看一眼主进程还要不要宿主：发来了 `shutdown`，或者已经不在了，都是不要。
    pub fn still_wanted(&mut self) -> bool {
        !matches!(
            self.0.try_recv(),
            Ok(Command::Shutdown { .. } | Command::Refuse {})
                | Err(mpsc::error::TryRecvError::Disconnected)
        )
    }
}

/// 接上主进程并打招呼。主进程不接受（或已经不在了）时为 None，宿主应当退出。在主线程上最先调用；另起一个只读通道的线程，它不碰
/// 环境变量。
pub fn connect(app_version: Option<&str>, safe_mode: bool) -> anyhow::Result<Option<Commands>> {
    let input = File::from(own(std::io::stdin())?);
    let output = File::from(own(std::io::stdout())?);
    crate::daemon::detach_stdio(true);
    let channel = Channel {
        out: Mutex::new(output),
        next: AtomicU64::new(1),
        pending: Mutex::new(Some(HashMap::new())),
    };
    if CHANNEL.set(channel).is_err() {
        anyhow::bail!("the broker is already connected");
    }
    let (sender, receiver) = mpsc::unbounded_channel();
    std::thread::Builder::new()
        .name("host-broker".into())
        .spawn(move || read(input, sender))?;
    emit(&Event::Hello {
        shell_api_version: SHELL_API_VERSION,
        engine_protocol_version: ENGINE_PROTOCOL_VERSION,
        data_schema_version: DATA_SCHEMA_VERSION,
        app_version,
        safe_mode,
    });
    let mut commands = Commands(receiver);
    Ok(match commands.0.blocking_recv() {
        Some(Command::Welcome {}) => Some(commands),
        _ => None,
    })
}

/// 本进程是不是桌面端起的。
pub fn connected() -> bool {
    CHANNEL.get().is_some()
}

#[cfg(unix)]
fn own(stream: impl std::os::fd::AsFd) -> std::io::Result<std::os::fd::OwnedFd> {
    stream.as_fd().try_clone_to_owned()
}

#[cfg(windows)]
fn own(
    stream: impl std::os::windows::io::AsHandle,
) -> std::io::Result<std::os::windows::io::OwnedHandle> {
    stream.as_handle().try_clone_to_owned()
}

/// 发一条通知。主进程已经不在时写不进去，丢掉。
pub fn emit(event: &Event<'_>) {
    write(&serde_json::to_value(event).expect("broker event serializes"));
}

fn write(frame: &Value) {
    let Some(channel) = CHANNEL.get() else {
        return;
    };
    let mut line = frame.to_string();
    line.push('\n');
    let mut out = channel.out.lock();
    let _ = out.write_all(line.as_bytes()).and_then(|()| out.flush());
}

/// 向主进程发一个请求，等到应答。主进程答得有快有慢（读钥匙串可能要用户允许），需要时限的由调用方加；主进程不在了时失败。
pub async fn request(method: &str, params: Value) -> anyhow::Result<Value> {
    let channel = CHANNEL
        .get()
        .ok_or_else(|| anyhow::anyhow!("the host was not started by the desktop app"))?;
    let id = channel.next.fetch_add(1, Ordering::Relaxed);
    let (waiter, answer) = oneshot::channel();
    match &mut *channel.pending.lock() {
        Some(pending) => pending.insert(id, waiter),
        None => anyhow::bail!("the desktop app is gone"),
    };
    write(&json!({ "id": id, "method": method, "params": params }));
    match answer.await {
        Ok(Ok(result)) => Ok(result),
        Ok(Err(error)) => Err(anyhow::Error::new(RequestError {
            message: format!("{method}: {}", error.message),
            code: error.code,
        })),
        Err(_) => anyhow::bail!("the desktop app is gone"),
    }
}

/// 起插件运行时进程的一方：桌面端主进程。
pub struct DesktopApp;

impl RuntimeSpawner for DesktopApp {
    fn start(&self, spawn: Spawn) -> BoxFuture<'static, anyhow::Result<u32>> {
        async move {
            let started = request("runtime.start", serde_json::to_value(&spawn)?).await?;
            started
                .get("pid")
                .and_then(Value::as_u64)
                .and_then(|pid| u32::try_from(pid).ok())
                .ok_or_else(|| anyhow::anyhow!("runtime.start did not answer with a pid"))
        }
        .boxed()
    }

    fn stop(&self, id: u64) {
        emit(&Event::RuntimeStop { id });
    }
}

/// 读到结尾或读到不成形的帧为止。之后等应答的请求全部失败，[`Commands`] 随之读到结尾。
fn read(input: File, commands: mpsc::UnboundedSender<Command>) {
    let mut input = BufReader::new(input);
    let mut line = Vec::new();
    loop {
        line.clear();
        match (&mut input).take(MAX_FRAME).read_until(b'\n', &mut line) {
            Ok(read) if read > 0 && line.ends_with(b"\n") => {}
            _ => break,
        }
        match parse(&line) {
            Ok(Incoming::Command(command)) => {
                let _ = commands.send(command);
            }
            Ok(Incoming::Reply(reply)) => {
                let waiter = CHANNEL
                    .get()
                    .and_then(|channel| channel.pending.lock().as_mut()?.remove(&reply.id));
                if let Some(waiter) = waiter {
                    let _ = waiter.send(match reply.error {
                        Some(error) => Err(error),
                        None => Ok(reply.result),
                    });
                }
            }
            // 主进程与宿主是同一个安装包里的一套，读不懂就是坏了
            Err(error) => {
                tracing::error!("the desktop app sent an invalid frame: {error}");
                break;
            }
        }
    }
    if let Some(channel) = CHANNEL.get() {
        *channel.pending.lock() = None;
    }
}

enum Incoming {
    Command(Command),
    Reply(Reply),
}

fn parse(line: &[u8]) -> serde_json::Result<Incoming> {
    let frame: Value = serde_json::from_slice(line)?;
    Ok(if frame.get("event").is_some() {
        Incoming::Command(serde_json::from_value(frame)?)
    } else {
        Incoming::Reply(serde_json::from_value(frame)?)
    })
}

impl ShutdownMode {
    /// 等在跑的轮次多久。
    pub fn wait(self, deadline_ms: u64) -> Duration {
        match self {
            ShutdownMode::Graceful => Duration::from_millis(deadline_ms),
            ShutdownMode::Abort => Duration::ZERO,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 与主进程的 `engine-process.ts` 对照：两边写的是同一种形状。
    #[test]
    fn frames_have_the_shape_the_desktop_app_expects() {
        assert_eq!(
            serde_json::to_value(Event::Ready {
                url: "ws://x",
                ticket: "t",
                disabled: &[]
            })
            .unwrap(),
            json!({ "event": "ready", "params": { "url": "ws://x", "ticket": "t", "disabled": [] } })
        );
        assert_eq!(
            serde_json::to_value(Event::StopRequested { restart: true }).unwrap(),
            json!({ "event": "stopRequested", "params": { "restart": true } })
        );
        let command = |text: &str| match parse(text.as_bytes()) {
            Ok(Incoming::Command(command)) => command,
            _ => panic!("not a command: {text}"),
        };
        assert_eq!(
            command(r#"{"event":"welcome","params":{}}"#),
            Command::Welcome {}
        );
        assert_eq!(
            command(r#"{"event":"shutdown","params":{"mode":"graceful","deadlineMs":2000}}"#),
            Command::Shutdown {
                mode: ShutdownMode::Graceful,
                deadline_ms: 2000
            }
        );
        assert_eq!(
            command(r#"{"event":"shutdown","params":{"mode":"abort"}}"#),
            Command::Shutdown {
                mode: ShutdownMode::Abort,
                deadline_ms: 0
            }
        );
        assert_eq!(
            command(r#"{"event":"runtimeOutput","params":{"id":2,"data":"aGk="}}"#),
            Command::RuntimeOutput {
                id: 2,
                data: "aGk=".into()
            }
        );
        assert_eq!(
            command(r#"{"event":"runtimeExited","params":{"id":2,"code":-1}}"#),
            Command::RuntimeExited { id: 2, code: -1 }
        );
        assert_eq!(
            serde_json::to_value(Event::RuntimeStop { id: 2 }).unwrap(),
            json!({ "event": "runtimeStop", "params": { "id": 2 } })
        );
    }

    #[test]
    fn replies_carry_a_result_or_an_error() {
        let reply = |text: &str| match parse(text.as_bytes()) {
            Ok(Incoming::Reply(reply)) => {
                let error = reply.error.map(|error| (error.message, error.code));
                (reply.id, reply.result, error)
            }
            _ => panic!("not a reply: {text}"),
        };
        assert_eq!(reply(r#"{"id":3,"result":"x"}"#), (3, json!("x"), None));
        assert_eq!(reply(r#"{"id":4,"result":null}"#), (4, Value::Null, None));
        assert_eq!(
            reply(r#"{"id":5,"error":{"message":"denied"}}"#),
            (5, Value::Null, Some(("denied".to_owned(), None)))
        );
        assert_eq!(
            reply(r#"{"id":6,"error":{"message":"m","code":"credentials/locked"}}"#).2,
            Some(("m".to_owned(), Some("credentials/locked".to_owned())))
        );
        assert!(parse(b"{}").is_err());
        assert!(parse(br#"{"event":"unknown"}"#).is_err());
    }
}
