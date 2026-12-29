//! 手机端的 JSON-RPC 方法，照 0.12 的 rpc.ts：只认小程序用到的 10 个方法（`initialize`、`thread/start`、`thread/resume`、
//! `thread/read`、`turn/start`、`turn/interrupt` 与 `remoteControl/{desktopIndex/read, models/list, permissionMode/update,
//! session/delete}`；`models/list` 是 0.13 加的），其余一律回「方法不存在」。旧版的 app-server 对远程连接不设限，手机能调读写文件、执行命令等任意方法，0.12 起收紧。
//!
//! 另有一条虚拟的宿主协议连接：控制端调 `host/open` 取对它放开的宿主协议方法
//! （`{methods: [{name, stream}]}`）并开出连接，之后双向用 `host/frame {frame}` 通知搬宿主协议的帧，帧与本机 WebSocket 上的
//! 完全相同，由宿主协议的分发器按控制端处理（只能调放开的方法）。再调一次 `host/open` 换一条新的，旧的随之结束。见 [`crate::hub`]。
//!
//! 方法的实际操作由 [`Desktop`]（宿主一侧，见 [`crate::desktop`]）完成；这里只管参数校验、错误码与回给手机的形状。
//! 连接看着哪些会话、桌面端发给手机的请求在 [`crate::hub`]。

use std::future::Future;
use std::sync::Arc;

use ftai_agent::interactions::{Answer, InteractionItem, Outcome};
use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use ts_rs::TS;

use crate::clients::ConnId;
use crate::hub::Hub;
use crate::peer::consumer::PeerConsumer;
use crate::peer::wire;
use crate::translate::{StreamAttempt, Turn};

pub const RPC_INVALID_REQUEST: i64 = -32600;
pub const RPC_METHOD_NOT_FOUND: i64 = -32601;
pub const RPC_INVALID_PARAMS: i64 = -32602;
pub const RPC_INTERNAL_ERROR: i64 = -32603;

/// 回给手机的 JSON-RPC 错误；说明是英文（同旧版 app-server），小程序原样显示在「xx 失败：」之后。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
}

impl RpcError {
    pub fn new(code: i64, message: impl Into<String>) -> RpcError {
        RpcError {
            code,
            message: message.into(),
        }
    }

    /// 宿主一侧的意外失败：照 0.12 以 -32603 回给手机，并记一条日志。
    pub fn internal(message: impl Into<String>) -> RpcError {
        RpcError::new(RPC_INTERNAL_ERROR, message)
    }
}

/// 被控端在 `initialize` 响应里附带的环境摘要（经端到端加密通道传给控制端，不经中转服务端明文暴露）。
///
/// 新加的项一律 `default`：两端版本常常不同，旧版被控端不报。取值会增加的（沙箱、开机自启的状况）用字符串：枚举遇到不认识的
/// 取值时整份都解析不出来，连版本与系统也丢了。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemoteHostInfo")]
pub struct HostInfo {
    pub app_version: String,
    pub os: String,
    pub arch: String,
    #[serde(default)]
    pub local_ip: Option<String>,
    #[serde(default)]
    pub unattended: bool,
    /// 主目录，控制端据此把路径缩写成 `~`。
    #[serde(default)]
    pub home_dir: Option<String>,
    /// 不在项目里的新对话在哪个目录运行。
    #[serde(default)]
    pub default_dir: Option<String>,
    /// 命令沙箱的状况（只有 Linux 报）：`ready`、`missing`（没装 bubblewrap）、`unusable`（装了但系统不让用）。不是 `ready`
    /// 时对话里的命令都要逐条批准。
    #[serde(default)]
    pub command_sandbox: Option<String>,
    /// 装好沙箱并让它生效的命令；`missing` 时才有。
    #[serde(default)]
    pub sandbox_install_command: Option<String>,
    /// 开机自启的状况（只有命令行安装在 Linux 上的报）：`enabled`、`needsLinger`（设置过，但没人登录时不会起来）、`off`、
    /// `unsupported`（没有用户级 systemd）。
    #[serde(default)]
    pub autostart: Option<String>,
    /// 让开机自启生效的命令；`needsLinger`、`off` 时才有。
    #[serde(default)]
    pub autostart_fix_command: Option<String>,
}

/// 界面的三种权限模式，桌面端与手机端共用一份（存在界面的偏好里）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum PermissionMode {
    Request,
    AutoReview,
    Full,
}

impl PermissionMode {
    pub fn parse(text: &str) -> Option<PermissionMode> {
        match text {
            "request" => Some(PermissionMode::Request),
            "autoReview" => Some(PermissionMode::AutoReview),
            "full" => Some(PermissionMode::Full),
            _ => None,
        }
    }

    /// 对应的权限预设，同界面（`request` → 只读，`autoReview` → 替我审批，`full` → 完全访问）。
    pub fn preset(self) -> &'static str {
        match self {
            PermissionMode::Request => "read-only",
            PermissionMode::AutoReview => "guardian",
            PermissionMode::Full => "danger-full-access",
        }
    }
}

/// 新建或继续的会话：手机端显示模型与目录。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadInfo {
    pub session_id: String,
    pub model: String,
    pub model_provider: String,
    pub cwd: String,
}

/// 手机端会话列表（`remoteControl/desktopIndex/read`）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopIndex {
    pub projects: Vec<IndexProject>,
    pub sessions: Vec<IndexSession>,
    pub permission_mode: Option<PermissionMode>,
    pub available: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProject {
    pub id: String,
    pub name: String,
    pub folder_path: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexSession {
    pub id: String,
    pub thread_id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
    pub remote: bool,
}

/// 手机端的模型选择项（`remoteControl/models/list`）：桌面的模型目录，provider 名是宿主的路由名。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteModels {
    pub providers: Vec<RemoteModelProvider>,
    /// 不指定模型时实际会用的；目录为空时没有。
    pub default: Option<RemoteModelDefault>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteModelProvider {
    pub name: String,
    pub display_name: String,
    pub models: Vec<RemoteModel>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteModel {
    pub id: String,
    pub name: String,
    /// 可选的思考强度（目录给的顺序）；不支持选择的模型不下发。
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub reasoning_efforts: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_reasoning_effort: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteModelDefault {
    pub provider: String,
    pub model: String,
}

/// 手机传来的模型选择（小程序的 provider 名、模型 id 与思考强度）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ModelChoice {
    pub model_provider: Option<String>,
    pub model: Option<String>,
    /// 不传用模型的默认强度；不是这个模型支持的值时同样忽略。
    pub reasoning_effort: Option<String>,
}

/// 开始看一个会话时宿主给的：目录与最近一轮的事件（日志的行，从最后一个 `turn/start` 起）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct WatchSeed {
    pub cwd: String,
    pub events: Vec<Value>,
    /// 宿主此刻看到的最后一个事件的 seq（没有事件时 -1）：之后经分发任务晚到的、不大于它的事件已经算在里面。
    pub through: i64,
    /// 此刻内存中尚未落盘的助手流式文本。
    pub streaming: Vec<StreamAttempt>,
}

/// 读取会话各轮历史的快照；`through_seq` 仅当宿主能精确给出事件边界时提供。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TurnsSnapshot {
    pub turns: Vec<Turn>,
    pub through_seq: Option<i64>,
}

/// 手机端方法在宿主上的操作，以及集线器要宿主做的事。
pub trait Desktop: Send + Sync + 'static {
    fn app_version(&self) -> &str;
    /// 被控端环境摘要：在 `initialize` 响应里附带，控制端用来展示版本、系统架构、局域网地址与要处理的问题。
    fn host_info(&self) -> impl Future<Output = Option<HostInfo>> + Send {
        async { None }
    }
    fn start_thread(
        &self,
        choice: ModelChoice,
        cwd: Option<String>,
    ) -> impl Future<Output = Result<ThreadInfo, RpcError>> + Send;
    fn resume_thread(
        &self,
        session_id: String,
        choice: ModelChoice,
    ) -> impl Future<Output = Result<ThreadInfo, RpcError>> + Send;
    fn read_turns(
        &self,
        session_id: String,
    ) -> impl Future<Output = Result<Vec<Turn>, RpcError>> + Send;
    fn read_turns_snapshot(
        &self,
        session_id: String,
    ) -> impl Future<Output = Result<TurnsSnapshot, RpcError>> + Send {
        async move {
            Ok(TurnsSnapshot {
                turns: self.read_turns(session_id).await?,
                through_seq: None,
            })
        }
    }
    fn start_turn(
        &self,
        session_id: String,
        input: TurnInput,
    ) -> impl Future<Output = Result<(), RpcError>> + Send;
    /// 没在运行（已经结束或从未开始）时什么也不做，对手机来说结果相同。
    fn interrupt_turn(&self, session_id: &str);
    fn desktop_index(&self) -> impl Future<Output = Result<DesktopIndex, RpcError>> + Send;
    /// 手机端的模型选择项，与桌面模型选择器列的一致；每次调用先按桌面的节流刷新账号清单。
    fn models(&self) -> impl Future<Output = Result<RemoteModels, RpcError>> + Send;
    /// 手机改了默认权限模式：记下并推给界面，存不下时报错、不改。广播给各台手机由集线器做。
    fn update_permission_mode(&self, mode: PermissionMode) -> Result<(), RpcError>;
    fn delete_session(
        &self,
        session_id: String,
    ) -> impl Future<Output = Result<(), RpcError>> + Send;
    /// 开始看一个会话；会话不在时为 None。在集线器的锁里调用，不能回头调用集线器。
    fn watch_seed(&self, session_id: &str) -> Option<WatchSeed>;
    /// 列出会话此刻仍等待答复的审批与提问（在集线器锁里调用，不能回头调用集线器）。
    fn pending_interactions(&self, _session_id: &str) -> Vec<InteractionItem> {
        Vec::new()
    }
    /// 交给核心的审批答复与提问回答；请求已经撤回或答过时返回 false。
    fn respond(&self, id: &str, outcome: Outcome) -> bool;
    fn answer(&self, id: &str, answers: Option<Vec<Answer>>) -> bool;
    /// 被看着的会话变了（界面据此判断哪些会话由手机驱动）。
    fn watched_changed(&self);
    /// 起一个随插件撤销的任务（手机端的每个请求一个）。
    fn spawn(&self, task: BoxFuture<'static, ()>);
    /// 控制端共享来的工具登记在这里；没有时不向控制端声明支持。
    fn peer_tools(&self) -> Option<Arc<PeerConsumer>> {
        None
    }
    /// 宿主协议的方法表（虚拟连接用）；没有时 `host/open` 回「方法不存在」。
    fn host_protocol(&self) -> Option<Arc<ftai_remote::Remote>> {
        None
    }
}

/// 可选的字符串参数：没有或 null 时为 None，空串也算没给；不是字符串时报参数错误。
fn optional_string(params: &Map<String, Value>, key: &str) -> Result<Option<String>, RpcError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok((!text.is_empty()).then(|| text.clone())),
        Some(_) => Err(RpcError::new(
            RPC_INVALID_PARAMS,
            format!("{key} must be a string"),
        )),
    }
}

fn required_string(params: &Map<String, Value>, key: &str) -> Result<String, RpcError> {
    optional_string(params, key)?
        .ok_or_else(|| RpcError::new(RPC_INVALID_PARAMS, format!("{key} is required")))
}

/// JS 的 `trim()` 去掉的字符（`char::is_whitespace` 多认一个 U+0085，少认 BOM）。
fn js_blank(text: &str) -> bool {
    text.chars()
        .all(|c| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

/// 手机发来的一张图片：从 data URL 拆出的格式与 base64 数据。支不支持这种格式、大小与尺寸由核心准入时检查。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InputImage {
    pub media_type: String,
    pub data: String,
}

/// 手机发来的一个文件：文件名与 base64 数据（data URL 里声明的格式不用，核心按文件存）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InputFile {
    pub name: String,
    pub data: String,
}

/// `turn/start` 的输入：各段文字拼在一起（全是空白时为空串），图片、文件跟在文字之后，同桌面输入区。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TurnInput {
    pub text: String,
    pub images: Vec<InputImage>,
    pub files: Vec<InputFile>,
    /// 发送方客户端请求 id（`source.rpcId`），供协同端广播时识别自己发出的消息。
    pub request_id: Option<String>,
}

/// 小程序的图片是 `data:<格式>;base64,<数据>`（UserInput.Image 的 url）；http(s) 地址不替手机去下载。
fn input_image(url: &Value) -> Result<InputImage, RpcError> {
    let invalid = || RpcError::new(RPC_INVALID_PARAMS, "image url must be a base64 data URL");
    let (media_type, data) = url
        .as_str()
        .and_then(|url| url.strip_prefix("data:"))
        .and_then(|rest| rest.split_once(";base64,"))
        .ok_or_else(invalid)?;
    let media_type = media_type.to_ascii_lowercase();
    if !media_type.starts_with("image/") || data.is_empty() {
        return Err(invalid());
    }
    Ok(InputImage {
        media_type,
        data: data.to_owned(),
    })
}

/// 小程序的文件是 `{type: "file", name, url: "data:<格式>;base64,<数据>"}`；没有文件名的叫「文件」。
fn input_file(part: &Value) -> Result<InputFile, RpcError> {
    let invalid = || RpcError::new(RPC_INVALID_PARAMS, "file url must be a base64 data URL");
    let data = part["url"]
        .as_str()
        .and_then(|url| url.strip_prefix("data:"))
        .and_then(|rest| rest.split_once(";base64,"))
        .map(|(_, data)| data)
        .filter(|data| !data.is_empty())
        .ok_or_else(invalid)?;
    let name = part["name"]
        .as_str()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("文件");
    Ok(InputFile {
        name: name.to_owned(),
        data: data.to_owned(),
    })
}

/// `turn/start` 的输入：文字、图片与文件（新版小程序可以只发附件），认不出的类型忽略。
fn turn_input(params: &Map<String, Value>) -> Result<TurnInput, RpcError> {
    let Some(Value::Array(input)) = params.get("input") else {
        return Err(RpcError::new(RPC_INVALID_PARAMS, "input must be an array"));
    };
    let mut text = String::new();
    let mut images = Vec::new();
    let mut files = Vec::new();
    for part in input {
        match part["type"].as_str() {
            Some("text") => text.push_str(part["text"].as_str().unwrap_or_default()),
            Some("image") => images.push(input_image(&part["url"])?),
            Some("file") => files.push(input_file(part)?),
            _ => {}
        }
    }
    if js_blank(&text) {
        if images.is_empty() && files.is_empty() {
            return Err(RpcError::new(RPC_INVALID_PARAMS, "input has no text"));
        }
        text.clear();
    }
    Ok(TurnInput {
        text,
        images,
        files,
        request_id: optional_string(params, "clientRequestId")?,
    })
}

fn thread_response(info: &ThreadInfo) -> Value {
    json!({
        "thread": { "id": info.session_id, "cwd": info.cwd, "turns": [] },
        "model": info.model,
        "modelProvider": info.model_provider,
        "cwd": info.cwd,
    })
}

/// RPC 回包发出后要在集线器同一把锁里追加的收尾动作。
pub(crate) enum PostDispatch {
    WatchSession(String),
    CloseUnpaired(Option<String>),
}

/// 执行手机端的一个请求。`thread/start`、`thread/resume` 之后这条连接看着那个会话。
pub async fn dispatch<D: Desktop>(
    hub: &Arc<Hub<D>>,
    conn: ConnId,
    method: &str,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    let (result, post) = dispatch_rpc(hub, conn, method, params).await?;
    match post {
        Some(PostDispatch::WatchSession(session_id)) => hub.watch(conn, &session_id),
        Some(PostDispatch::CloseUnpaired(public_key)) => {
            hub.close_after_unpair(conn, public_key.as_deref());
        }
        None => {}
    }
    Ok(result)
}

/// 供 [`Hub`] 使用的分发入口：对 `thread/start` / `thread/resume` 返回待监听的会话 id，
/// 由 [`Hub`] 在发送 RPC 响应之后再登记监听并重放挂起交互，保证响应帧先于重放请求到达。
pub(crate) async fn dispatch_rpc<D: Desktop>(
    hub: &Arc<Hub<D>>,
    conn: ConnId,
    method: &str,
    params: &Map<String, Value>,
) -> Result<(Value, Option<PostDispatch>), RpcError> {
    let desktop = hub.desktop();
    let result = match method {
        "initialize" => {
            if let Some(info) = params.get("clientInfo").and_then(Value::as_object) {
                let name = info
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned);
                let version = info
                    .get("version")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned);
                hub.set_client_info(conn, name, version);
            }
            let user_agent = format!("FtAi Desktop/{}", desktop.app_version());
            let mut reply = json!({ "userAgent": user_agent });
            if let Some(host_info) = desktop.host_info().await {
                reply["hostInfo"] = json!(host_info);
            }
            // 对方声明了才回：小程序与旧版桌面端收到的应答不变
            if desktop.peer_tools().is_some()
                && params.get("capabilities").is_some_and(wire::declares_in)
            {
                reply["capabilities"] = wire::declared();
            }
            reply
        }
        "thread/start" => {
            // 手机传来的 provider 配置与登录令牌不交给宿主：用桌面自己的登录与模型路由
            let choice = ModelChoice {
                model_provider: optional_string(params, "modelProvider")?,
                model: optional_string(params, "model")?,
                reasoning_effort: optional_string(params, "reasoningEffort")?,
            };
            let cwd = optional_string(params, "cwd")?;
            let info = desktop.start_thread(choice, cwd).await?;
            return Ok((
                thread_response(&info),
                Some(PostDispatch::WatchSession(info.session_id)),
            ));
        }
        "thread/resume" => {
            let thread_id = required_string(params, "threadId")?;
            let choice = ModelChoice {
                model_provider: optional_string(params, "modelProvider")?,
                model: optional_string(params, "model")?,
                reasoning_effort: optional_string(params, "reasoningEffort")?,
            };
            let info = desktop.resume_thread(thread_id, choice).await?;
            return Ok((
                thread_response(&info),
                Some(PostDispatch::WatchSession(info.session_id)),
            ));
        }
        "thread/read" => {
            let thread_id = required_string(params, "threadId")?;
            let snapshot = match params.get("includeTurns") == Some(&Value::Bool(true)) {
                true => desktop.read_turns_snapshot(thread_id.clone()).await?,
                false => TurnsSnapshot::default(),
            };
            let mut result = json!({ "thread": { "id": thread_id, "turns": snapshot.turns } });
            if let Some(through_seq) = snapshot.through_seq {
                result["throughSeq"] = json!(through_seq);
            }
            result
        }
        "turn/start" => {
            let thread_id = required_string(params, "threadId")?;
            let input = turn_input(params)?;
            // 先 thread/start 或 thread/resume，这条连接才收得到这一轮的通知（同 app-server）
            if !hub.is_watching(conn, &thread_id) {
                return Err(RpcError::new(
                    RPC_INVALID_REQUEST,
                    format!("thread {thread_id} is not loaded on this connection"),
                ));
            }
            desktop.start_turn(thread_id, input).await?;
            json!({})
        }
        "turn/interrupt" => {
            desktop.interrupt_turn(&required_string(params, "threadId")?);
            json!({})
        }
        "remoteControl/desktopIndex/read" => serde_json::to_value(desktop.desktop_index().await?)
            .expect("the desktop index serializes"),
        "remoteControl/models/list" => {
            serde_json::to_value(desktop.models().await?).expect("the model list serializes")
        }
        "remoteControl/permissionMode/update" => {
            let mode = params
                .get("permissionMode")
                .and_then(Value::as_str)
                .and_then(PermissionMode::parse)
                .ok_or_else(|| {
                    RpcError::new(
                        RPC_INVALID_PARAMS,
                        "permissionMode must be request, autoReview or full",
                    )
                })?;
            desktop.update_permission_mode(mode)?;
            // 广播给所有手机端（含改的那台）
            hub.broadcast(
                "remoteControl/permissionMode/changed",
                json!({ "permissionMode": mode }),
            );
            json!({})
        }
        "remoteControl/session/delete" => {
            let session_id = required_string(params, "sessionId")?;
            desktop.delete_session(session_id.clone()).await?;
            json!({ "threadId": session_id })
        }
        "remoteControl/device/unpair" => {
            let public_key = hub.unpair_caller(conn).await?;
            return Ok((json!({}), Some(PostDispatch::CloseUnpaired(public_key))));
        }
        "host/open" => {
            // 控制端以 `host/open` 的应答为就绪，那时就要用上 `initialize` 应答里的环境摘要与能力声明
            hub.initialized(conn).await;
            let methods = hub.open_host(conn)?;
            json!({ "methods": methods })
        }
        // 用添加码接进来的桌面端在配对之后调一次：带不带附加凭据都调，好让这一侧尽早收尾
        "join/complete" => match hub.complete_join(conn, Value::Object(params.clone())).await {
            Some(result) => Value::Object(result),
            None => {
                return Err(RpcError::new(
                    RPC_INVALID_REQUEST,
                    "this device is not being added",
                ));
            }
        },
        _ => {
            return Err(RpcError::new(
                RPC_METHOD_NOT_FOUND,
                format!("{method} is not available to remote clients"),
            ));
        }
    };
    Ok((result, None))
}
