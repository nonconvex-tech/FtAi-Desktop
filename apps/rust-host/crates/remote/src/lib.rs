//! 宿主协议：渲染进程调用宿主的方法。传输是 WebSocket（见宿主可执行文件的 server.rs），每条消息一个 JSON 文本帧：
//!
//! - 请求 `{"id": 1, "method": "sessions.list", "params": …}`；
//! - 应答 `{"id": 1, "result": …}` 或 `{"id": 1, "error": {"code": …, "message": …, "details"?: …}}`；
//! - 流式方法先逐条推 `{"id": 1, "item": …}`，结束时 `{"id": 1, "result": null}`，出错时以 `error` 结束；
//! - 客户端发 `{"cancel": 1}` 取消一个进行中的调用或流。
//!
//! 宿主主动推送与向界面要答复都写成流式方法，没有宿主发起的请求。错误给稳定的错误码，由界面翻译。
//! 方法登记在 [`Remote`] 服务上，挂在登记者的作用域上：插件停用时它的方法随之撤销（同 0.12 插件挂载 remote 命名空间），
//! 之后的调用答 `unknown_method`；撤销时还在进行的调用与流随之结束，答 `unavailable`，不再持有插件的状态。
//!
//! 宿主启动时插件在后台 apply、陆续登记方法，页面却可能更早连上来调用（冷启动时的 `providers.list`）。宿主用
//! [`Remote::starting`] 建表、插件都启动完时 [`Remote::open`]：在此之前还没登记的方法先等，开门后再查一次，
//! 有就照常调用，没有才答 `unknown_method`（界面靠它判断插件没组合，不能把它当成暂时的失败去重试）。
//! 已经登记的方法不等；开门之后没有的方法立即答 `unknown_method`。
//!
//! 远程控制的控制端（手机、别的桌面端）经加密流里的虚拟连接调用同一张表（[`serve`] 的 [`Caller::Controller`]），只能调
//! 登记它的插件声明了对控制端放开的方法（[`Remote::open_to_controllers`]），其余答 `unknown_method`，与方法不存在一样。
//! 默认不放开；方法若包含分级数据或能力，另按传输层给的 [`Caller::current`] 限制。放开的全部方法由宿主的
//! 测试与仓库里的清单比对（crates/host/tests/controller_methods.rs）。

mod failure;

use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;

use ftai_atomic_write::ReadOnly;
use ftai_framework::{Context, Disposal, ServiceKey};
use futures::future::BoxFuture;
use futures::stream::BoxStream;
use futures::{FutureExt, Stream, StreamExt};
use parking_lot::Mutex;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{mpsc, watch};
use tokio::task::AbortHandle;

pub use failure::{AppError, Diagnostic, ErrorCategory, Reporting, UserAction, redact};

pub const REMOTE: ServiceKey<Remote> = ServiceKey::new("remote");

/// 方法的失败：稳定的错误码加给日志看的说明；界面翻译时要用的参数（如上限、路径）放在 `details` 里，不拼进说明。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl RemoteError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> RemoteError {
        RemoteError {
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }

    /// 带上给界面翻译用的参数。
    pub fn with_details(mut self, details: Value) -> RemoteError {
        self.details = Some(details);
        self
    }

    /// 宿主内部错误：界面只显示通用失败，说明进日志。
    pub fn internal(error: impl std::fmt::Display) -> RemoteError {
        RemoteError::new("internal", error.to_string())
    }
}

impl std::fmt::Display for RemoteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for RemoteError {}

impl From<anyhow::Error> for RemoteError {
    /// 包在 anyhow 里的 RemoteError（如建会话时 `agent/created` 的监听者给的）原样取回，其余是内部错误。
    fn from(error: anyhow::Error) -> RemoteError {
        let error = match error.downcast::<RemoteError>() {
            Ok(error) => return error,
            Err(error) => error,
        };
        if error.is::<ReadOnly>() {
            return RemoteError::new(ReadOnly::CODE, "a file on disk cannot be changed now")
                .classified(
                    ErrorCategory::Storage,
                    &[UserAction::Retry, UserAction::ExportDiagnostics],
                )
                .caused_by(format!("{error:#}"));
        }
        RemoteError::internal(format!("{error:#}"))
    }
}

type CallFn = Arc<dyn Fn(Value) -> BoxFuture<'static, Result<Value, RemoteError>> + Send + Sync>;
type StreamFn = Arc<
    dyn Fn(Value) -> Result<BoxStream<'static, Result<Value, RemoteError>>, RemoteError>
        + Send
        + Sync,
>;

#[derive(Clone)]
enum Method {
    Call(CallFn),
    Stream(StreamFn),
}

/// 一个方法与登记者作用域的撤销信号。
#[derive(Clone)]
struct Registered {
    method: Method,
    disposal: Disposal,
    /// 对远程控制的控制端放开（[`Remote::open_to_controllers`]）。
    for_controllers: bool,
    desktop_only: bool,
}

tokio::task_local! {
    static CALLER: Caller;
}

impl Caller {
    /// 仅在协议调用所在任务内有效。不从 JSON 取值，也不向插件回调或新起的任务传播。
    pub fn current() -> Self {
        CALLER.try_with(|caller| *caller).unwrap_or(Self::Local)
    }
}

/// 谁在调。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Caller {
    /// 命令行、插件进程等普通本机客户端。
    Local,
    /// 与桌面主进程生命周期绑定的本机应用页面。
    Desktop,
    /// 经远程控制连上来的控制端：只能调对它放开的方法。
    Controller,
}

/// 对控制端放开的一个方法（控制端连上时取一次，界面据此决定显示哪些功能）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MethodInfo {
    pub name: &'static str,
    /// 流式方法。
    pub stream: bool,
}

/// 已登记的方法表。
pub struct Remote {
    methods: Mutex<HashMap<&'static str, Registered>>,
    /// 宿主启动完了没有，见模块说明。
    open: watch::Sender<bool>,
}

/// 一直开着的表：测试与不经宿主启动的场合用。
impl Default for Remote {
    fn default() -> Remote {
        Remote {
            methods: Mutex::default(),
            open: watch::Sender::new(true),
        }
    }
}

fn params<P: DeserializeOwned>(value: Value) -> Result<P, RemoteError> {
    serde_json::from_value(value)
        .map_err(|error| RemoteError::new("invalid_params", error.to_string()))
}

fn to_value<T: Serialize>(value: T) -> Result<Value, RemoteError> {
    serde_json::to_value(value).map_err(RemoteError::internal)
}

impl Remote {
    /// 宿主启动期间的表：[`Remote::open`] 之前，还没登记的方法先等。
    pub fn starting() -> Remote {
        Remote {
            open: watch::Sender::new(false),
            ..Remote::default()
        }
    }

    /// 插件都启动完了：之后还没登记的方法立即答 `unknown_method`，等着的调用再查一次。
    pub fn open(&self) {
        self.open.send_replace(true);
    }

    /// 仅本机桌面可见，登记时即限定权限，不存在先发布再收紧的窗口。
    pub fn desktop(&self) -> Registration<'_> {
        Registration {
            remote: self,
            desktop_only: true,
        }
    }

    pub fn call<P, R, F, Fut>(
        &self,
        ctx: &Context,
        name: &'static str,
        handler: F,
    ) -> anyhow::Result<()>
    where
        P: DeserializeOwned + Send + 'static,
        R: Serialize + Send + 'static,
        F: Fn(P) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<R, RemoteError>> + Send + 'static,
    {
        Registration {
            remote: self,
            desktop_only: false,
        }
        .call(ctx, name, handler)
    }

    pub fn stream<P, I, F, S>(
        &self,
        ctx: &Context,
        name: &'static str,
        handler: F,
    ) -> anyhow::Result<()>
    where
        P: DeserializeOwned + Send + 'static,
        I: Serialize + Send + 'static,
        F: Fn(P) -> S + Send + Sync + 'static,
        S: Stream<Item = Result<I, RemoteError>> + Send + 'static,
    {
        Registration {
            remote: self,
            desktop_only: false,
        }
        .stream(ctx, name, handler)
    }
}

pub struct Registration<'a> {
    remote: &'a Remote,
    desktop_only: bool,
}

impl Registration<'_> {
    /// 登记一个请求/应答方法，随 `ctx` 撤销。同名方法已存在时返回错误。
    pub fn call<P, R, F, Fut>(
        &self,
        ctx: &Context,
        name: &'static str,
        handler: F,
    ) -> anyhow::Result<()>
    where
        P: DeserializeOwned + Send + 'static,
        R: Serialize + Send + 'static,
        F: Fn(P) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<R, RemoteError>> + Send + 'static,
    {
        let handler = Arc::new(handler);
        let method: CallFn = Arc::new(move |value| {
            let handler = handler.clone();
            async move { to_value(handler(params(value)?).await?) }.boxed()
        });
        self.insert(ctx, name, Method::Call(method))
    }

    /// 登记一个流式方法，随 `ctx` 撤销。
    pub fn stream<P, I, F, S>(
        &self,
        ctx: &Context,
        name: &'static str,
        handler: F,
    ) -> anyhow::Result<()>
    where
        P: DeserializeOwned + Send + 'static,
        I: Serialize + Send + 'static,
        F: Fn(P) -> S + Send + Sync + 'static,
        S: Stream<Item = Result<I, RemoteError>> + Send + 'static,
    {
        let method: StreamFn = Arc::new(move |value| {
            let stream = handler(params(value)?);
            Ok(stream.map(|item| item.and_then(to_value)).boxed())
        });
        self.insert(ctx, name, Method::Stream(method))
    }

    fn insert(&self, ctx: &Context, name: &'static str, method: Method) -> anyhow::Result<()> {
        {
            let mut methods = self.remote.methods.lock();
            if methods.contains_key(name) {
                anyhow::bail!("remote method `{name}` is already registered");
            }
            methods.insert(
                name,
                Registered {
                    method,
                    disposal: ctx.disposal(),
                    for_controllers: false,
                    desktop_only: self.desktop_only,
                },
            );
        }
        // 撤销时摘掉。Remote 由宿主提供、活得比所有插件久，用弱引用免得插件作用域持有它
        let remote = ctx.get(REMOTE).map(|remote| Arc::downgrade(&remote));
        ctx.effect(move || {
            if let Some(remote) = remote.and_then(|remote| remote.upgrade()) {
                remote.methods.lock().remove(name);
            }
        });
        Ok(())
    }
}

impl Remote {
    /// 把登记过的这些方法对控制端放开。由登记它们的插件在登记之后调用，谁的方法谁决定；方法撤销时放开随之撤销，插件再启用时
    /// 重新登记、重新声明。有没登记过的名字时报错，一个也不放开。
    pub fn open_to_controllers(&self, names: &[&'static str]) -> anyhow::Result<()> {
        let mut methods = self.methods.lock();
        if let Some(missing) = names.iter().find(|name| !methods.contains_key(*name)) {
            anyhow::bail!("remote method `{missing}` is not registered");
        }
        if let Some(name) = names.iter().find(|name| methods[**name].desktop_only) {
            anyhow::bail!("remote method `{name}` is desktop only");
        }
        for name in names {
            if let Some(registered) = methods.get_mut(name) {
                registered.for_controllers = true;
            }
        }
        Ok(())
    }

    /// 此刻对控制端放开的方法，按名字排序。
    pub fn controller_methods(&self) -> Vec<MethodInfo> {
        let mut methods: Vec<MethodInfo> = self
            .methods
            .lock()
            .iter()
            .filter(|(_, registered)| registered.for_controllers)
            .map(|(name, registered)| MethodInfo {
                name,
                stream: matches!(registered.method, Method::Stream(_)),
            })
            .collect();
        methods.sort_by_key(|method| method.name);
        methods
    }

    fn method(&self, name: &str) -> Option<Registered> {
        self.methods.lock().get(name).cloned()
    }

    /// 查方法；还没登记、宿主又还在启动时，等启动完再查一次。
    async fn resolve(&self, name: &str) -> Option<Registered> {
        if let Some(method) = self.method(name) {
            return Some(method);
        }
        // 发送端就在 self 里，等待期间不会关闭
        let _ = self.open.subscribe().wait_for(|open| *open).await;
        self.method(name)
    }

    pub fn method_count(&self) -> usize {
        self.methods.lock().len()
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Incoming {
    Request {
        id: u64,
        method: String,
        #[serde(default)]
        params: Value,
    },
    Cancel {
        cancel: u64,
    },
}

#[derive(Serialize)]
#[serde(untagged)]
enum Outgoing {
    Result { id: u64, result: Value },
    Error { id: u64, error: RemoteError },
    Item { id: u64, item: Value },
}

/// 服务本机的一条连接，见 [`serve`]。
pub async fn serve_connection(
    remote: Arc<Remote>,
    incoming: impl Stream<Item = String> + Unpin,
    outgoing: mpsc::UnboundedSender<String>,
) {
    serve(remote, Caller::Local, incoming, outgoing).await
}

/// 服务一条连接：`incoming` 是客户端发来的文本帧，要发给客户端的帧写进 `outgoing`；`caller` 是控制端时只能调对它放开的
/// 方法。每个请求单独一个任务，互不阻塞；`incoming` 结束（连接断开）时中止全部进行中的调用与流。
pub async fn serve(
    remote: Arc<Remote>,
    caller: Caller,
    mut incoming: impl Stream<Item = String> + Unpin,
    outgoing: mpsc::UnboundedSender<String>,
) {
    let running: Arc<Mutex<HashMap<u64, AbortHandle>>> = Arc::default();
    while let Some(frame) = incoming.next().await {
        let message = match serde_json::from_str::<Incoming>(&frame) {
            Ok(message) => message,
            Err(error) => {
                tracing::warn!("ignored invalid remote frame: {error}");
                continue;
            }
        };
        match message {
            Incoming::Cancel { cancel } => {
                if let Some(handle) = running.lock().remove(&cancel) {
                    handle.abort();
                }
            }
            Incoming::Request { id, method, params } => {
                let send = outgoing.clone();
                let done = running.clone();
                let remote = remote.clone();
                // 持锁起任务再登记：任务结束时摘除登记要等登记完成，不会先摘后登记留下残留
                let mut tasks = running.lock();
                let task = tokio::spawn(async move {
                    run(&remote, caller, id, &method, params, &send).await;
                    done.lock().remove(&id);
                });
                tasks.insert(id, task.abort_handle());
            }
        }
    }
    for (_, handle) in running.lock().drain() {
        handle.abort();
    }
}

async fn invoke(
    method: Method,
    id: u64,
    params: Value,
    emit: &impl Fn(Outgoing),
) -> Result<Value, RemoteError> {
    match method {
        Method::Call(call) => call(params).await,
        Method::Stream(stream) => {
            let mut items = stream(params)?;
            while let Some(item) = items.next().await {
                emit(Outgoing::Item { id, item: item? });
            }
            Ok(Value::Null)
        }
    }
}

async fn run(
    remote: &Remote,
    caller: Caller,
    id: u64,
    method: &str,
    params: Value,
    send: &mpsc::UnboundedSender<String>,
) {
    let emit = |message: Outgoing| {
        // 连接已断开时发不出去，任务随后被中止
        let _ = send.send(serde_json::to_string(&message).expect("remote message serializes"));
    };
    // 没对控制端放开的方法对它来说就是不存在
    let resolved = remote
        .resolve(method)
        .await
        .filter(|registered| match caller {
            Caller::Desktop => true,
            Caller::Local => !registered.desktop_only,
            Caller::Controller => registered.for_controllers && !registered.desktop_only,
        });
    let outcome = match resolved {
        None => Err(RemoteError::new(
            "unknown_method",
            format!("unknown method `{method}`"),
        )),
        // 登记者的作用域撤销（插件停用、依赖撤销、宿主退出）时丢掉进行中的调用：方法已摘掉，它不会自己结束
        Some(Registered {
            method: registered,
            disposal,
            ..
        }) => disposal
            .until_disposed(CALLER.scope(caller, invoke(registered, id, params, &emit)))
            .await
            .unwrap_or_else(|| {
                Err(RemoteError::new(
                    "unavailable",
                    format!("the plugin providing `{method}` has stopped"),
                ))
            }),
    };
    match outcome {
        Ok(result) => emit(Outgoing::Result { id, result }),
        Err(error) => {
            let error = error.at_boundary(method);
            emit(Outgoing::Error { id, error })
        }
    }
}
