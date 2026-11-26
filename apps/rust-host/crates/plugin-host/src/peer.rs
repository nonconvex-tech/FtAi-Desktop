//! 插件协议的一端：子进程 stdin/stdout 上每行一条 JSON，双向都能发请求。
//!
//! - 请求 `{"id", "method", "params"}`，应答 `{"id", "result"}` 或 `{"id", "error": {"code", "message", "details"?}}`；通知没有
//!   `id`。
//!   两端各自编号，凭有没有 `method` 区分请求与应答。
//! - 顺序：对端发来的消息按到达顺序处理，同步的处理（注册、监听、插件记录）就地完成再读下一条；
//!   所以 TS 插件在钩子里做的注册一定先于这个钩子的答复生效（docs/rust-host 的跨进程规则：调用顺序 FIFO）。
//!   可能等待的处理（`next` 要回到宿主的监听链里，其中可能又调用 TS）另起任务，不阻塞读取。
//! - 对端退出时，等待中的请求全部以 `disconnected` 失败。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use futures::future::BoxFuture;
use serde::Serialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot, watch};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PeerError {
    pub code: String,
    pub message: String,
    /// 错误码的参数（宿主服务的 `ApiError::details`），没有时不写出。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl PeerError {
    pub fn new(code: &str, message: impl Into<String>) -> PeerError {
        PeerError {
            code: code.to_owned(),
            message: message.into(),
            details: None,
        }
    }
}

impl std::fmt::Display for PeerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

/// 对端发来的一条请求或通知怎么处理。
pub enum Handling {
    /// 就地完成（不等待），读下一条之前已经生效。
    Done(Result<Value, PeerError>),
    /// 要等待：另起任务完成后应答。
    Later(BoxFuture<'static, Result<Value, PeerError>>),
}

pub type Handler = Arc<dyn Fn(&str, Value) -> Handling + Send + Sync>;

pub struct Peer {
    out: mpsc::UnboundedSender<String>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, PeerError>>>>,
    next: AtomicU64,
    /// 对端已关闭（插件进程退出）；等它的一方经 [`Peer::closed`] 订阅。
    closed: watch::Sender<bool>,
}

/// 随读循环结束关掉连接，正常结束与 panic 都走这里。
struct CloseOnExit(Arc<Peer>);

impl Drop for CloseOnExit {
    fn drop(&mut self) {
        self.0.close();
    }
}

impl Peer {
    /// 在一对流上开一个端点：`handler` 处理对端的请求与通知；返回端点与读取任务（对端关闭时结束）。
    pub fn start<R, W>(
        reader: R,
        writer: W,
        handler: Handler,
    ) -> (Arc<Peer>, tokio::task::JoinHandle<()>)
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (out, mut to_write) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            let mut writer = writer;
            while let Some(mut line) = to_write.recv().await {
                line.push('\n');
                if writer.write_all(line.as_bytes()).await.is_err() || writer.flush().await.is_err()
                {
                    break;
                }
            }
        });
        let peer = Arc::new(Peer {
            out,
            pending: Mutex::new(HashMap::new()),
            next: AtomicU64::new(1),
            closed: watch::Sender::new(false),
        });
        let reading = peer.clone();
        let task = tokio::spawn(async move {
            // 读循环因为 panic 退出时也要关：否则等答复的调用都挂住，宿主也不知道要换进程
            let closing = CloseOnExit(reading);
            let mut lines = BufReader::new(reader).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                closing.0.receive(&line, &handler);
            }
        });
        (peer, task)
    }

    fn send(&self, message: Value) {
        let _ = self.out.send(message.to_string());
    }

    fn receive(self: &Arc<Self>, line: &str, handler: &Handler) {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            tracing::warn!("ignored invalid plugin protocol line");
            return;
        };
        let id = message.get("id").and_then(Value::as_u64);
        match (message.get("method").and_then(Value::as_str), id) {
            (Some(method), id) => {
                let params = message.get("params").cloned().unwrap_or(Value::Null);
                let handling = handler(method, params);
                let Some(id) = id else { return };
                match handling {
                    Handling::Done(result) => self.reply(id, result),
                    Handling::Later(future) => {
                        let peer = self.clone();
                        tokio::spawn(async move { peer.reply(id, future.await) });
                    }
                }
            }
            (None, Some(id)) => {
                let result = match message.get("error") {
                    Some(error) => Err(PeerError {
                        details: error
                            .get("details")
                            .filter(|details| !details.is_null())
                            .cloned(),
                        ..PeerError::new(
                            error["code"].as_str().unwrap_or("error"),
                            error["message"].as_str().unwrap_or_default(),
                        )
                    }),
                    None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
                };
                if let Some(waiter) = self.pending.lock().unwrap().remove(&id) {
                    let _ = waiter.send(result);
                }
            }
            (None, None) => tracing::warn!("ignored plugin protocol message without method or id"),
        }
    }

    fn reply(&self, id: u64, result: Result<Value, PeerError>) {
        self.send(match result {
            Ok(result) => json!({ "id": id, "result": result }),
            Err(error) => json!({ "id": id, "error": error }),
        });
    }

    fn close(&self) {
        self.closed.send_replace(true);
        for (_, waiter) in self.pending.lock().unwrap().drain() {
            let _ = waiter.send(Err(PeerError::new("disconnected", "plugin process exited")));
        }
    }

    pub async fn request(&self, method: &str, params: Value) -> Result<Value, PeerError> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, sender);
        // 对端已经关闭：close 不会再看到这个请求，自己失败
        if *self.closed.borrow() {
            self.pending.lock().unwrap().remove(&id);
            return Err(PeerError::new("disconnected", "plugin process exited"));
        }
        self.send(json!({ "id": id, "method": method, "params": params }));
        receiver
            .await
            .unwrap_or_else(|_| Err(PeerError::new("disconnected", "plugin process exited")))
    }

    pub fn notify(&self, method: &str, params: Value) {
        self.send(json!({ "method": method, "params": params }));
    }

    /// 对端关闭（插件进程退出）时完成；已经关闭时立即完成。
    pub fn closed(&self) -> impl Future<Output = ()> + Send + 'static {
        let mut closed = self.closed.subscribe();
        async move {
            // 端点本身没了也算关闭
            let _ = closed.wait_for(|closed| *closed).await;
        }
    }
}
