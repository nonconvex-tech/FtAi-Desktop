//! 宿主的客户端一侧：拉起同目录的宿主（已在跑就连上它；查状态时只连不拉起，[`find`]）与宿主协议。命令行不连生命周期通道（见 main.rs）。
//!
//! 桌面安装包里的 `ftai` 只用 [`find`]，没有宿主时打开应用（desktop.rs）；下面说的拉起只用于命令行安装包。
//!
//! 宿主是每个数据目录一个的后台服务（crates/host/src/daemon.rs）。不带参数运行宿主可执行文件，它起后台服务或找到已在跑的那个，
//! 把宿主协议的地址（带令牌）写在 stdout 上（crates/host/src/lifecycle.rs）。数据目录正被另一份安装的后台服务使用时，它不动
//! 那个服务，只说是谁占着（[`Launched::Occupied`]）；用户明确要改用这一份时带 `--takeover` 再拉起。数据目录由宿主自己按 `FTAI_HOST_HOME` 定，这里
//! 原样带过去。宿主协议的帧见 crates/remote：请求 `{id, method, params}`，应答 `{id, result}` 或 `{id, error}`，流式方法逐条推
//! `{id, item}`，客户端发 `{cancel: id}` 取消。

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use futures::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

/// 同目录的宿主可执行文件。经符号链接运行时按真实位置找。
pub fn binary() -> anyhow::Result<PathBuf> {
    let exe = std::env::current_exe()?;
    let exe = exe.canonicalize().unwrap_or(exe);
    let name = if cfg!(windows) {
        "ftai-rust-host.exe"
    } else {
        "ftai-rust-host"
    };
    let host = exe.with_file_name(name);
    anyhow::ensure!(host.is_file(), "{} is missing", host.display());
    Ok(host)
}

/// 在跑的宿主：宿主协议的地址（带令牌）与它的进程。
pub struct Endpoint {
    pub url: String,
    pub pid: u32,
}

/// 占着这个数据目录的另一份安装的后台服务。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Occupant {
    /// 起它的宿主可执行文件。
    pub executable: String,
    pub version: Option<String>,
    pub pid: u32,
}

/// 拉起的结果。
pub enum Launched {
    Ready(Endpoint),
    /// 另一份安装的后台服务在用这个数据目录，没动它。
    Occupied(Occupant),
}

/// 拉起宿主，或连上这个数据目录上已在跑的那个。`takeover` 是用户明确要改用这一份安装：另一份安装的后台服务占着时请它退出。
pub async fn launch(takeover: bool) -> anyhow::Result<Launched> {
    run(takeover.then_some("--takeover"))
        .await?
        .ok_or_else(|| anyhow::anyhow!("the host did not start"))
}

/// 只看这个数据目录上有没有宿主在跑，不拉起（宿主的 `--find`）：没有时为 None。查状态用，免得把没在跑的服务拉起来再报「在运行」。
pub async fn find() -> anyhow::Result<Option<Launched>> {
    run(Some("--find")).await
}

/// 运行宿主可执行文件，读它 stdout 上的消息：`ready`、`occupied`，`--find` 时还有 `not-running`（为 None）。
async fn run(arg: Option<&str>) -> anyhow::Result<Option<Launched>> {
    let output = tokio::process::Command::new(binary()?)
        .args(arg)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?
        .wait_with_output()
        .await?;
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        match (event["type"].as_str(), event["url"].as_str()) {
            (Some("ready"), Some(url)) => {
                return Ok(Some(Launched::Ready(Endpoint {
                    url: url.to_owned(),
                    pid: event["pid"].as_u64().unwrap_or_default() as u32,
                })));
            }
            (Some("occupied"), _) => {
                return Ok(Some(Launched::Occupied(Occupant {
                    executable: event["executable"].as_str().unwrap_or_default().to_owned(),
                    version: event["version"].as_str().map(str::to_owned),
                    pid: event["pid"].as_u64().unwrap_or_default() as u32,
                })));
            }
            (Some("not-running"), _) => return Ok(None),
            (Some("fatal"), _) => {
                anyhow::bail!("{}", event["message"].as_str().unwrap_or("the host failed"))
            }
            _ => {}
        }
    }
    anyhow::bail!("the host exited without becoming ready ({})", output.status)
}

/// 一次调用的失败。
#[derive(Debug)]
pub enum CallError {
    /// 宿主给的稳定错误码与说明；`reason` 是服务端给出的原因（有的错误带）；`details` 是错误带的其余参数（如点名的包、
    /// 路由不可用的原因），没有时为 null。
    Remote {
        code: String,
        message: String,
        reason: Option<String>,
        details: Value,
    },
    /// 连接断了。
    Disconnected,
}

impl CallError {
    /// 宿主协议上的错误对象（`{ code, message, details }`，即宿主的 `RemoteError`），取走其中的 `details`。
    pub fn remote(error: &mut Value) -> CallError {
        CallError::Remote {
            code: error["code"].as_str().unwrap_or_default().to_owned(),
            message: error["message"].as_str().unwrap_or_default().to_owned(),
            reason: error["details"]["message"]
                .as_str()
                .filter(|reason| !reason.is_empty())
                .map(str::to_owned),
            details: error["details"].take(),
        }
    }
}

impl std::fmt::Display for CallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CallError::Remote { code, message, .. } => write!(f, "{code}: {message}"),
            CallError::Disconnected => write!(f, "the connection to the host was lost"),
        }
    }
}

impl std::error::Error for CallError {}

enum Frame {
    Item(Value),
    Done(Result<Value, CallError>),
}

type Calls = Arc<Mutex<HashMap<u64, mpsc::UnboundedSender<Frame>>>>;

/// 宿主协议的一条连接。
pub struct Client {
    next: AtomicU64,
    outgoing: mpsc::UnboundedSender<Value>,
    calls: Calls,
}

impl Client {
    pub async fn connect(endpoint: &Endpoint) -> anyhow::Result<Client> {
        let (socket, _) = tokio_tungstenite::connect_async(endpoint.url.as_str()).await?;
        let (mut sink, mut frames) = socket.split();
        let (outgoing, mut queued) = mpsc::unbounded_channel::<Value>();
        let calls: Calls = Arc::default();
        tokio::spawn(async move {
            while let Some(frame) = queued.recv().await {
                if sink.send(Message::text(frame.to_string())).await.is_err() {
                    break;
                }
            }
        });
        let pending = calls.clone();
        tokio::spawn(async move {
            while let Some(Ok(message)) = frames.next().await {
                let Message::Text(text) = message else {
                    continue;
                };
                let Ok(mut frame) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                let Some(id) = frame["id"].as_u64() else {
                    continue;
                };
                let mut pending = pending.lock();
                if let Some(item) = frame.get_mut("item") {
                    if let Some(call) = pending.get(&id) {
                        let _ = call.send(Frame::Item(item.take()));
                    }
                } else if let Some(call) = pending.remove(&id) {
                    let done = match frame.get_mut("error") {
                        Some(error) => Err(CallError::remote(error)),
                        None => Ok(frame["result"].take()),
                    };
                    let _ = call.send(Frame::Done(done));
                }
            }
            // 连接断了：还在等的调用与流都收到断开
            pending.lock().clear();
        });
        Ok(Client {
            next: AtomicU64::new(1),
            outgoing,
            calls,
        })
    }

    fn start(&self, method: &str, params: Value) -> (u64, mpsc::UnboundedReceiver<Frame>) {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (sender, frames) = mpsc::unbounded_channel();
        self.calls.lock().insert(id, sender);
        if self
            .outgoing
            .send(json!({ "id": id, "method": method, "params": params }))
            .is_err()
        {
            self.calls.lock().remove(&id);
        }
        (id, frames)
    }

    /// 调用一个方法。
    pub async fn call(&self, method: &str, params: Value) -> Result<Value, CallError> {
        let (_, mut frames) = self.start(method, params);
        loop {
            match frames.recv().await {
                Some(Frame::Done(done)) => return done,
                Some(Frame::Item(_)) => {}
                None => return Err(CallError::Disconnected),
            }
        }
    }

    /// 调用一个方法，不等应答：应答到了没人收，丢掉。
    pub fn send(&self, method: &str, params: Value) {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let _ = self
            .outgoing
            .send(json!({ "id": id, "method": method, "params": params }));
    }

    /// 订阅一个流式方法。丢掉订阅即取消。
    pub fn subscribe(&self, method: &str, params: Value) -> Subscription {
        let (id, frames) = self.start(method, params);
        Subscription {
            id,
            frames,
            outgoing: self.outgoing.clone(),
            calls: self.calls.clone(),
        }
    }
}

/// 一条流：逐条给出推送，流结束或连接断开后给出 `None`。
pub struct Subscription {
    id: u64,
    frames: mpsc::UnboundedReceiver<Frame>,
    outgoing: mpsc::UnboundedSender<Value>,
    calls: Calls,
}

impl Subscription {
    pub async fn next(&mut self) -> Option<Result<Value, CallError>> {
        match self.frames.recv().await? {
            Frame::Item(item) => Some(Ok(item)),
            Frame::Done(Err(error)) => Some(Err(error)),
            Frame::Done(Ok(_)) => None,
        }
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        if self.calls.lock().remove(&self.id).is_some() {
            let _ = self.outgoing.send(json!({ "cancel": self.id }));
        }
    }
}
