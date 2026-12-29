//! 桌面端当控制端：经 ft-ai-server 的中转连同账号登记的另一台被控端，在
//! 端到端加密的流里开虚拟的宿主协议连接，把帧在本机界面与被控端之间搬运。渲染进程不直接出网，这些都在宿主里做。
//!
//! - 设备列表：`GET /api/v1/desktop/remote/servers`，同账号登记的全部被控端与在线状态，这台机器自己的那条标出来。
//! - 连接：`GET /api/v1/desktop/remote/servers/{id}/ws`。一条 WebSocket 就是一条流，上面直接收发 JSON-RPC 消息，信封、确认与
//!   切片由中转代办；中转每 30 秒 ping 一次，读着连接就会自动回 pong。
//! - 握手是控制端一侧（[`crate::e2e`]，同小程序）：hello 带设备标识（安装标识）、设备名（主机名）与长期公钥；被控端答
//!   「未受信任」时把验证码交给界面显示，用户到被控端上输入，等它就绪。就绪后 `initialize`、`host/open`，之后被控端的
//!   `host/frame` 原样交给界面，界面的帧经 `send` 发过去。
//! - 身份：控制端自己的长期私钥另存一条凭据（[`CONTROLLER_KEY_REF`]），不与被控身份共用；第一次连接时生成。
//! - 核对对方：被控端的长期公钥记在 [`crate::known_hosts`]。与记着的不同以 `identity-changed` 结束；没记过的走完握手后以
//!   `identity-unconfirmed`（显示过验证码）或 `identity-unverified`（对方没要验证码）结束，`details.hostKey` 是这把公钥，
//!   用户确认后经 `trustHostKey` 记下再连。核对通过之前不发任何业务内容。
//! - 一次连接是 `ftaiRemoteControl.connect` 的一条流：界面取消或丢掉它就断开，断开、握手失败、被控端拒绝都以错误结束这条流，
//!   不自动重连（界面决定要不要再连）。
//! - 添加新机器（[`crate::join`]）：`startJoin` 生成添加码并向账号服务登记，界面把它放进安装命令；`watchJoin` 跟着这次
//!   添加走到新机器上线；之后 `connect` 带上 `joinId`，握手时出示证明，被控端的证明也对上了才经 `join/complete` 交接附加凭据。
//!   添加码只在内存里，同一时刻只有一次添加，新的顶掉旧的，用掉或过期后丢掉。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ftai_framework::Context;
use ftai_plugin_credentials_keyring::store::StoreUnusable;
use ftai_plugin_credentials_keyring::{CredentialProvider, CredentialRef};
use ftai_plugin_ftai_account::types::{DeviceEnrollmentStatus, FtaiConnection};
use ftai_remote::RemoteError;
use futures::stream::{SplitSink, SplitStream};
use futures::{SinkExt, Stream, StreamExt};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use ts_rs::TS;
use url::Url;

use crate::api::{self, DesktopIdentity};
use crate::e2e::{
    Direction, E2E_ERROR, E2E_FEATURE_PAIRING_MISMATCH, E2E_HELLO, E2E_JOIN_PROOF, E2E_MSG,
    E2E_READY, E2E_REVEAL, E2E_VERSION, FrameOpener, FrameSealer, Key, Transcript, commitment,
    decode_key, derive_client_session, encode_key, public_key_of, random_secret, same_bytes,
    sanitize_device_field,
};
use crate::envelope::REASSEMBLED_MAX_BYTES;
use crate::hub::HOST_KEEPALIVE;
use crate::join::{JOIN_TTL, JoinCode, JoinKey, Side, proof};
use crate::known_hosts::KnownHosts;
use crate::peer::provider::{Link, PeerProvider};
use crate::peer::wire;
use crate::relay::{Failure, Io, dial};
use crate::rpc::HostInfo;
use crate::service::{Account, network_client, network_tunnel};

/// 控制端长期私钥在凭据里的引用。
pub const CONTROLLER_KEY_REF: &str = "FTAI_REMOTE_CONTROL_CONTROLLER_KEY";
/// 连上中转（含 WebSocket 握手）最多等多久。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// 被控端回 hello 最多等多久；等本机确认配对不算在内，那边有自己的过期。
const HELLO_TIMEOUT: Duration = Duration::from_secs(30);
/// 空闲时向被控端发加密保活通知的间隔（须远小于被控端 10 分钟的 `CLIENT_IDLE_MS`）。
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(240);
/// 控制端直连中转的单条 WebSocket 帧与消息上限：被控端按信封协议切片发出、中转重组后直接整条下发，
/// 上限需覆盖 [`REASSEMBLED_MAX_BYTES`]（100 MiB）并预留 1 MiB 封装余量，
/// 避免沿用 tungstenite 默认 16 MiB 单帧上限导致长会话重放断连。
pub const CONTROLLER_WS_MAX_MESSAGE_BYTES: usize = REASSEMBLED_MAX_BYTES + 1024 * 1024;
/// 虚拟连接上自己发的几个请求的 id。
const INITIALIZE_ID: u64 = 1;
const HOST_OPEN_ID: u64 = 2;
const JOIN_COMPLETE_ID: u64 = 3;
const UNPAIR_ID: u64 = 4;

enum Outgoing {
    Frame(Value),
    Unpair(tokio::sync::oneshot::Sender<()>),
}

/// 添加新机器时的几个时间，测试里调短。
#[derive(Debug, Clone, Copy)]
pub struct JoinTiming {
    /// 跟着一次添加时多久问一次账号服务、设备列表。
    pub poll: Duration,
    /// 登录确认之后等新机器上线（开启远程控制、登记到中转）最多多久。
    pub online_timeout: Duration,
    /// 带着添加码连接时，被控端认了证明会立刻就绪。过了这么久还没就绪，才当作它要人工配对、把验证码交给界面：免得
    /// 验证码在界面上闪一下。
    pub reply_grace: Duration,
}

impl Default for JoinTiming {
    fn default() -> JoinTiming {
        JoinTiming {
            poll: Duration::from_secs(2),
            online_timeout: Duration::from_secs(120),
            reply_grace: Duration::from_secs(2),
        }
    }
}

type Socket = WebSocketStream<Box<dyn Io>>;

/// 同账号登记的一台被控端（`ftaiRemoteControl.devices`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemoteDevice")]
pub struct Device {
    pub server_id: String,
    pub name: String,
    /// Rust 的系统名（macos、linux、windows）。
    pub os: String,
    /// Rust 的架构名（aarch64、x86_64）；服务端未返回时为空串。
    pub arch: String,
    /// 登记时报给服务端的宿主版本号；未知时为 null。
    pub app_version: Option<String>,
    pub online: bool,
    /// 最近一次在线的毫秒时间戳（服务端返回，用于离线设备展示）；未知时为 null。
    pub last_online_at: Option<u64>,
    /// 这台机器自己（安装标识相同）。
    pub current: bool,
}

/// 被控端对控制端放开的一个宿主协议方法。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(rename = "RemoteHostMethod")]
pub struct HostMethod {
    pub name: String,
    pub stream: bool,
}

/// `ftaiRemoteControl.connect` 的推送。
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(rename = "RemoteConnectEvent")]
pub enum ConnectEvent {
    /// 被控端要配对：把验证码显示给用户，到被控端的界面或命令行里输入。
    Pairing { code: String },
    /// 就绪：之后用 `connection` 经 `ftaiRemoteControl.send` 发帧；`methods` 是被控端放开的方法。
    #[serde(rename_all = "camelCase")]
    Ready {
        connection: u64,
        methods: Vec<HostMethod>,
        /// 被控端在 `initialize` 里附带的环境摘要（版本、系统架构、局域网 IP 与运行模式）。
        host_info: Option<HostInfo>,
    },
    /// 被控端发来的一帧宿主协议。
    Frame {
        #[ts(type = "unknown")]
        frame: Value,
    },
    /// 带着添加码连上、双方的证明都对上了：`credential` 是共享给它的附加凭据去向。与 `ready` 谁先到不一定。
    Joined { credential: JoinKey },
}

/// `ftaiRemoteControl.startJoin` 的结果：`code` 放进给用户复制的安装命令，`joinId` 用来跟进与连接。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemoteJoinStart")]
pub struct JoinStart {
    pub join_id: String,
    pub code: String,
    /// 多少秒后过期。
    pub expires_in: u64,
}

/// `ftaiRemoteControl.watchJoin` 的推送：同一步只推一次，`online`、`denied`、`expired` 之后流结束。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(rename = "RemoteJoinEvent")]
pub enum JoinEvent {
    /// 新机器还没发起登录（用户还没运行命令）。
    Waiting,
    /// 新机器发起了登录：界面在浏览器里打开 `verificationUri`，用户在那里确认。机器名是它自报的。
    Pending {
        #[serde(rename = "deviceName")]
        device_name: String,
        ip: Option<String>,
        #[serde(rename = "verificationUri")]
        verification_uri: String,
    },
    /// 用户确认了，等新机器上线。
    Approved,
    /// 新机器上线了：带着 `joinId` 连 `serverId`。
    Online {
        #[serde(rename = "serverId")]
        server_id: String,
    },
    /// 用户在确认页拒绝了。
    Denied,
    /// 没等到。
    Expired,
    /// 一时连不上账号服务，正在重试：界面说一声，不当成失败。之后问到的任何一步（哪怕与之前相同）都会再推一次，界面据此撤掉提示。
    Unreachable,
}

/// 进行中的一次添加。
struct Join {
    id: String,
    code: JoinCode,
}

/// `connect` 时说明这台设备是哪一次添加接进来的。
#[derive(Debug, Clone)]
pub struct Joining {
    /// `startJoin` 给的编号。
    pub join_id: String,
    /// 双方的证明都对上之后，是否把本机附加凭据共享给它。
    pub share_credential: bool,
}

fn error(code: &str, message: impl Into<String>) -> RemoteError {
    RemoteError::new(format!("ftai-remote-control/{code}"), message.into()).with_details(json!({}))
}

/// 被控端的身份没核对上；`details.hostKey` 是它这次出示的长期公钥，用户确认时原样交回，记下的就是用户看到的这一把。
fn identity_error(code: &str, host_key: &str) -> RemoteError {
    error(code, "the device's identity is not confirmed")
        .with_details(json!({ "hostKey": host_key }))
}

/// 构造控制端直连中转的 WebSocket 配置，同时放宽单帧与整条消息接收上限。
pub(crate) fn controller_ws_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_message_size(Some(CONTROLLER_WS_MAX_MESSAGE_BYTES))
        .max_frame_size(Some(CONTROLLER_WS_MAX_MESSAGE_BYTES))
}

/// 被控端的 `e2e/error` 码对应的错误码。
fn e2e_error(code: &str) -> RemoteError {
    let mapped = match code {
        "pairingRejected" => "pairing-rejected",
        "pairingExpired" => "pairing-expired",
        "pairingMismatch" => "pairing-mismatch",
        "pairingBusy" => "pairing-busy",
        "deviceRevoked" => "device-revoked",
        "unsupportedVersion" => "unsupported-version",
        _ => "handshake-failed",
    };
    error(
        mapped,
        format!("the remote device ended the handshake ({code})"),
    )
}

pub struct Controller {
    ctx: Context,
    account: Weak<dyn Account>,
    identity: DesktopIdentity,
    credentials: Arc<dyn CredentialProvider>,
    /// 没有出网插件时用的客户端（不跟随跳转）。
    direct: reqwest::Client,
    /// 控制端长期私钥；还没读过凭据时为 None。读与生成串行，免得并发的两次连接各生成一把。
    key: tokio::sync::Mutex<Option<Key>>,
    /// 就绪的连接：编号到发往被控端的动作。
    connections: Mutex<HashMap<u64, mpsc::UnboundedSender<Outgoing>>>,
    next: AtomicU64,
    /// 进行中的添加（见模块说明）。
    join: Mutex<Option<Arc<Join>>>,
    timing: JoinTiming,
    /// 空闲保活间隔（毫秒），默认 240 秒，测试里可调短。
    keepalive_ms: AtomicU64,
    /// 把本机能力共享给连着的被控端（[`crate::peer`]）。
    peer: Arc<PeerProvider>,
    /// 用户确认过的被控端。
    known_hosts: Arc<KnownHosts>,
    /// 登录的账号变了：连着的按新账号核对，不是同一个就断开。
    account_changes: watch::Sender<u64>,
    weak: Weak<Controller>,
}

/// 连接结束时摘掉登记。
struct Registered<'a> {
    controller: &'a Controller,
    id: u64,
}

impl Drop for Registered<'_> {
    fn drop(&mut self) {
        self.controller.connections.lock().remove(&self.id);
    }
}

/// 一条连接的任务：丢掉流（界面取消、插件撤销）时中止它，WebSocket 随之关闭。
struct Running(tokio::task::AbortHandle);

impl Drop for Running {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// 加密通道的两端。
struct Channel {
    write: SplitSink<Socket, Message>,
    read: SplitStream<Socket>,
    sealer: FrameSealer,
    opener: FrameOpener,
}

/// 读到的一条消息。
enum Incoming {
    /// 明文的 JSON-RPC 消息（握手报文与 `e2e/error`）。
    Plain(Value),
    /// 解开的加密消息。
    Sealed(Value),
}

impl Controller {
    pub fn new(
        ctx: Context,
        account: Weak<dyn Account>,
        identity: DesktopIdentity,
        credentials: Arc<dyn CredentialProvider>,
        timing: JoinTiming,
        peer: Arc<PeerProvider>,
        known_hosts: Arc<KnownHosts>,
    ) -> anyhow::Result<Arc<Controller>> {
        let direct = ftai_tls::http_client()
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Arc::new_cyclic(|weak| Controller {
            ctx,
            account,
            identity,
            credentials,
            direct,
            key: tokio::sync::Mutex::new(None),
            connections: Mutex::default(),
            next: AtomicU64::new(0),
            join: Mutex::default(),
            timing,
            keepalive_ms: AtomicU64::new(KEEPALIVE_INTERVAL.as_millis() as u64),
            peer,
            known_hosts,
            account_changes: watch::Sender::new(0),
            weak: weak.clone(),
        }))
    }

    /// 换人或退出：以上一个账号连着的都断开。界面按退避重连，那时用的是新账号。
    pub fn user_changed(&self) {
        self.account_changes.send_modify(|version| *version += 1);
        self.peer.user_changed();
    }

    /// 调整空闲保活间隔（测试里调短验证跨过 `CLIENT_IDLE_MS` 不断开）。
    pub fn set_keepalive(&self, interval: Duration) {
        self.keepalive_ms
            .store(interval.as_millis().max(1) as u64, Ordering::Relaxed);
    }

    fn connection(&self) -> Result<FtaiConnection, RemoteError> {
        self.account
            .upgrade()
            .and_then(|account| account.connection())
            .ok_or_else(|| error("signed-out", "not signed in"))
    }

    /// 控制端预签/上传/清理远程附件时所需的 HTTP 客户端与登录连接。
    pub(crate) fn attachment_context(
        &self,
    ) -> Result<(reqwest::Client, FtaiConnection), RemoteError> {
        let connection = self.connection()?;
        let http = network_client(&self.ctx, &self.direct);
        Ok((http, connection))
    }

    /// 服务端登记的同账号被控端，原样。
    async fn servers(&self) -> Result<Vec<Value>, RemoteError> {
        let connection = self.connection()?;
        let http = network_client(&self.ctx, &self.direct);
        api::servers(&http, &connection)
            .await
            .map_err(|failure| error("request-failed", failure.message))
    }

    /// 同账号登记的被控端，在线的在前，再按名字。
    pub async fn devices(&self) -> Result<Vec<Device>, RemoteError> {
        let servers = self.servers().await?;
        let text = |server: &Value, key: &str| server[key].as_str().unwrap_or_default().to_owned();
        let non_empty = |server: &Value, keys: &[&str]| {
            keys.iter()
                .find_map(|key| server[*key].as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        };
        let mut devices: Vec<Device> = servers
            .iter()
            .filter(|server| server["server_id"].is_string())
            .map(|server| Device {
                server_id: text(server, "server_id"),
                name: text(server, "name"),
                os: text(server, "os"),
                arch: text(server, "arch"),
                app_version: non_empty(server, &["app_server_version", "appVersion"]),
                online: server["online"] == true,
                last_online_at: parse_timestamp_millis(&server["last_online_at"])
                    .or_else(|| parse_timestamp_millis(&server["lastOnlineAt"])),
                current: server["installation_id"] == self.identity.installation_id.as_str(),
            })
            .collect();
        devices.sort_by(|a, b| b.online.cmp(&a.online).then_with(|| a.name.cmp(&b.name)));
        Ok(devices)
    }

    /// 注销当前账号下的一条被控端登记记录（用于清理不再使用的离线/测试机器）。
    pub async fn delete_device(&self, server_id: &str) -> Result<(), RemoteError> {
        let server_id = server_id.trim();
        if server_id.is_empty() {
            return Err(error("invalid-params", "serverId must not be empty"));
        }
        let connection = self.connection()?;
        let http = network_client(&self.ctx, &self.direct);
        api::delete_server(&http, &connection, server_id)
            .await
            .map_err(|failure| error("request-failed", failure.message))?;
        self.peer.forget(&connection.user_id, server_id)
    }

    /// 用户确认了这台被控端：记下它的长期公钥，之后的连接都要对得上。
    pub fn trust_host_key(&self, server_id: &str, host_key: &str) -> Result<(), RemoteError> {
        decode_key(Some(&json!(host_key)))
            .map_err(|_| error("invalid-params", "hostKey is not a public key"))?;
        self.trust(&self.connection()?.user_id, server_id, host_key)
    }

    /// 换了公钥时给旧公钥的共享随之作废，叫醒还连着的那条去停掉。
    fn trust(&self, user_id: &str, server_id: &str, host_key: &str) -> Result<(), RemoteError> {
        self.known_hosts.trust(user_id, server_id, host_key)?;
        self.peer.policy_changed();
        Ok(())
    }

    /// 不再认得这台被控端：给它的共享一起删掉，下一次连接按第一次处理，要用户重新确认。
    pub fn forget_host_key(&self, server_id: &str) -> Result<(), RemoteError> {
        self.peer.forget(&self.connection()?.user_id, server_id)
    }

    /// 开始添加一台新机器：生成添加码并以这台电脑的登录身份向账号服务登记，顶掉上一次没做完的添加。
    pub async fn start_join(&self) -> Result<JoinStart, RemoteError> {
        let account = self
            .account
            .upgrade()
            .ok_or_else(|| error("signed-out", "not signed in"))?;
        let code = JoinCode::generate().ok_or_else(|| error("request-failed", "no randomness"))?;
        let expires_in = account.enroll_device(code.enrollment()).await?;
        let join = Arc::new(Join {
            id: uuid::Uuid::new_v4().to_string(),
            code,
        });
        *self.join.lock() = Some(join.clone());
        // 没用掉的添加码不一直留在内存里：过了登记的有效期与等上线的时间就丢掉
        let (controller, id) = (self.weak.clone(), join.id.clone());
        let kept = JOIN_TTL + self.timing.online_timeout;
        self.ctx.spawn(async move {
            tokio::time::sleep(kept).await;
            if let Some(controller) = controller.upgrade() {
                controller.forget_join(&id);
            }
        });
        Ok(JoinStart {
            join_id: join.id.clone(),
            code: join.code.encode(),
            expires_in,
        })
    }

    fn joining(&self, join_id: &str) -> Option<Arc<Join>> {
        self.join.lock().clone().filter(|join| join.id == join_id)
    }

    fn forget_join(&self, join_id: &str) {
        let mut join = self.join.lock();
        if join.as_ref().is_some_and(|join| join.id == join_id) {
            join.take();
        }
    }

    /// 跟着一次添加：新机器发起登录、用户确认、新机器上线各推一次（[`JoinEvent`]）。界面取消或丢掉这条流就不再跟。
    pub fn watch_join(
        &self,
        join_id: String,
    ) -> impl Stream<Item = Result<JoinEvent, RemoteError>> + Send + 'static {
        let (events, received) = mpsc::unbounded_channel();
        let running = self.weak.upgrade().map(|controller| {
            let task = tokio::spawn(async move {
                if let Err(failure) = controller.follow_join(&join_id, &events).await {
                    let _ = events.send(Err(failure));
                }
            });
            Running(task.abort_handle())
        });
        futures::stream::unfold((received, running), |(mut received, running)| async move {
            let event = received.recv().await?;
            Some((event, (received, running)))
        })
    }

    async fn follow_join(
        &self,
        join_id: &str,
        events: &mpsc::UnboundedSender<Result<JoinEvent, RemoteError>>,
    ) -> Result<(), RemoteError> {
        let Some(join) = self.joining(join_id) else {
            let _ = events.send(Ok(JoinEvent::Expired));
            return Ok(());
        };
        let account = self
            .account
            .upgrade()
            .ok_or_else(|| error("signed-out", "not signed in"))?;
        let enrollment = join.code.enrollment();
        let mut last = None;
        let mut push = |event: JoinEvent| {
            if last.as_ref() != Some(&event) {
                last = Some(event.clone());
                let _ = events.send(Ok(event));
            }
        };
        let device = loop {
            match account.device_enrollment(enrollment.clone()).await {
                Ok(DeviceEnrollmentStatus::Waiting) => push(JoinEvent::Waiting),
                Ok(DeviceEnrollmentStatus::Pending {
                    device,
                    verification_uri,
                }) => push(JoinEvent::Pending {
                    device_name: device.device_name,
                    ip: device.ip,
                    verification_uri,
                }),
                Ok(DeviceEnrollmentStatus::Approved { device }) => {
                    push(JoinEvent::Approved);
                    break device;
                }
                Ok(DeviceEnrollmentStatus::Denied) => {
                    push(JoinEvent::Denied);
                    return Ok(());
                }
                Ok(DeviceEnrollmentStatus::Expired) => {
                    push(JoinEvent::Expired);
                    return Ok(());
                }
                // 一时连不上账号服务：告诉界面并接着问，登记自己会过期
                Err(failure) if failure.code == "ftai-account/unreachable" => {
                    push(JoinEvent::Unreachable)
                }
                Err(failure) => return Err(failure),
            }
            if events.is_closed() {
                return Ok(());
            }
            tokio::time::sleep(self.timing.poll).await;
        };
        // 登录确认了：新机器接着开启远程控制、登记到中转，按它报的设备标识（安装标识）在设备列表里等它上线
        let deadline = tokio::time::Instant::now() + self.timing.online_timeout;
        loop {
            // 一时取不到列表就接着等
            let servers = self.servers().await.unwrap_or_default();
            let online = servers.iter().find(|server| {
                server["installation_id"] == device.device_id.as_str() && server["online"] == true
            });
            if let Some(server_id) = online.and_then(|server| server["server_id"].as_str()) {
                push(JoinEvent::Online {
                    server_id: server_id.to_owned(),
                });
                return Ok(());
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(error(
                    "device-offline",
                    "the new device did not come online",
                ));
            }
            if events.is_closed() {
                return Ok(());
            }
            tokio::time::sleep(self.timing.poll).await;
        }
    }

    /// 连一台被控端：推配对验证码、就绪与被控端的帧，结束时以错误收尾（见模块说明）。`joining` 说明它是刚用添加码接进来
    /// 的；那次添加已经不在（用掉、过期、被顶掉）时照常连接。
    pub fn connect(
        &self,
        server_id: String,
        joining: Option<Joining>,
    ) -> impl Stream<Item = Result<ConnectEvent, RemoteError>> + Send + 'static {
        let (events, received) = mpsc::unbounded_channel();
        let running = self.weak.upgrade().map(|controller| {
            let task = tokio::spawn(async move {
                let join = joining.and_then(|joining| {
                    let join = controller.joining(&joining.join_id)?;
                    Some((join, joining.share_credential))
                });
                if let Err(failure) = controller.session(&server_id, join, &events).await {
                    tracing::warn!(
                        "remote-control: connection to {server_id} ended ({}): {}",
                        failure.code,
                        failure.message
                    );
                    let _ = events.send(Err(failure));
                }
            });
            Running(task.abort_handle())
        });
        futures::stream::unfold((received, running), |(mut received, running)| async move {
            let event = received.recv().await?;
            Some((event, (received, running)))
        })
    }

    /// 发一帧宿主协议给就绪的连接。
    pub fn send(&self, connection: u64, frame: Value) -> Result<(), RemoteError> {
        let connections = self.connections.lock();
        let to_device = connections
            .get(&connection)
            .ok_or_else(|| error("not-connected", "the connection is closed"))?;
        to_device
            .send(Outgoing::Frame(frame))
            .map_err(|_| error("not-connected", "the connection is closed"))
    }

    /// 控制端主动移除这台被控端：在关闭前向被控端发出解绑请求，让对方同步从已配对名单移除本机并断流。
    pub async fn unpair(&self, connection: u64) -> Result<(), RemoteError> {
        let to_device = self
            .connections
            .lock()
            .get(&connection)
            .cloned()
            .ok_or_else(|| error("not-connected", "the connection is closed"))?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        to_device
            .send(Outgoing::Unpair(tx))
            .map_err(|_| error("not-connected", "the connection is closed"))?;
        let _ = tokio::time::timeout(Duration::from_secs(2), rx).await;
        Ok(())
    }

    /// 控制端长期私钥：凭据里有就用，没有（或不合法）就生成并存下。存不下时这次照常用，记日志；重启后换成新的，被控端会要求重新配对。
    async fn key(&self) -> Result<Key, RemoteError> {
        let mut key = self.key.lock().await;
        if let Some(key) = *key {
            return Ok(key);
        }
        let reference = CredentialRef::new(CONTROLLER_KEY_REF).map_err(RemoteError::from)?;
        let stored = self
            .credentials
            .resolve(&reference)
            .await
            .map_err(|failure| {
                if failure.is::<StoreUnusable>() {
                    return error("credentials-not-saved", failure.to_string());
                }
                RemoteError::from(failure)
            })?
            .and_then(|stored| STANDARD.decode(&stored.value).ok())
            .and_then(|bytes| Key::try_from(bytes).ok());
        let found = match stored {
            Some(found) => found,
            None => {
                let created =
                    random_secret().map_err(|_| error("handshake-failed", "no randomness"))?;
                if let Err(failure) = self
                    .credentials
                    .set(&reference, &encode_key(&created))
                    .await
                {
                    tracing::warn!(
                        "remote-control: could not save the controller key: {failure:#}"
                    );
                }
                created
            }
        };
        *key = Some(found);
        Ok(found)
    }

    async fn open(
        &self,
        connection: &FtaiConnection,
        server_id: &str,
    ) -> Result<Socket, RemoteError> {
        let path = format!(
            "{}/api/v1/desktop/remote/servers/{}/ws",
            connection.base_url,
            percent_encoding::utf8_percent_encode(server_id, percent_encoding::NON_ALPHANUMERIC)
        );
        let mut url =
            Url::parse(&path).map_err(|failure| error("connect-failed", failure.to_string()))?;
        let secure = url.scheme() == "https";
        url.set_scheme(if secure { "wss" } else { "ws" })
            .map_err(|()| error("connect-failed", format!("cannot connect to {path}")))?;
        let opening = async {
            let tunnel = network_tunnel(&self.ctx, &url)
                .await
                .map_err(|failure| error("connect-failed", failure.to_string()))?;
            dial(
                tunnel,
                &url,
                &connection.headers,
                Some(controller_ws_config()),
            )
            .await
            .map_err(|failure| match failure {
                Failure::Rejected(401) => error("signed-out", "the server rejected the sign-in"),
                Failure::Rejected(404) => error("device-not-found", "the device is not registered"),
                Failure::Rejected(400) => error("device-offline", "the device is offline"),
                // 服务端自己出了问题：与网络不通分开说，用户知道不是自己这边的事
                Failure::Rejected(status @ 500..) => {
                    error("relay-unavailable", format!("HTTP {status}"))
                }
                Failure::Rejected(status) => error("connect-failed", format!("HTTP {status}")),
                Failure::Other(message) => error("connect-failed", message),
            })
        };
        tokio::time::timeout(CONNECT_TIMEOUT, opening)
            .await
            .unwrap_or_else(|_| Err(error("connect-timeout", "timed out")))
    }

    async fn session(
        &self,
        server_id: &str,
        join: Option<(Arc<Join>, bool)>,
        events: &mpsc::UnboundedSender<Result<ConnectEvent, RemoteError>>,
    ) -> Result<(), RemoteError> {
        // 先订阅再取账号：两步之间换了账号也看得到
        let mut account_changes = self.account_changes.subscribe();
        let connection = self.connection()?;
        let socket = self.open(&connection, server_id).await?;
        let pairing_key = join.as_ref().map(|(join, _)| join.code.pairing_key());
        let known = self
            .known_hosts
            .get(&connection.user_id, server_id)?
            .map(|host| host.host_key);
        let (mut channel, joined, host_key) = self
            .handshake(socket, pairing_key, known.as_deref(), events)
            .await?;
        // 添加码的证明只有真的那台机器给得出，不用再问用户；重装后又添加一次的，旧公钥随之换掉
        if joined {
            self.trust(&connection.user_id, server_id, &encode_key(&host_key))?;
        }
        channel
            .send_sealed(&json!({
                "id": INITIALIZE_ID,
                "method": "initialize",
                "params": {
                    "clientInfo": { "name": "FtAi Desktop", "version": self.identity.app_version },
                    "capabilities": wire::declared(),
                },
            }))
            .await?;
        // 被控端的证明也对上了，才是用户添加的那台机器：这时才经 `join/complete` 交接附加凭据（不共享也要通知其尽早收尾）。
        // 添加码到此用掉
        if let (Some((join, share_credential)), true) = (&join, joined) {
            let params = match self.account.upgrade() {
                Some(account) => account.prepare_join_payload(*share_credential).await,
                None => serde_json::Map::new(),
            };
            channel
                .send_sealed(&json!({
                    "id": JOIN_COMPLETE_ID,
                    "method": "join/complete",
                    "params": Value::Object(params),
                }))
                .await?;
            self.forget_join(&join.id);
        }
        channel
            .send_sealed(&json!({ "id": HOST_OPEN_ID, "method": "host/open", "params": {} }))
            .await?;
        let (to_device, mut outgoing) = mpsc::unbounded_channel::<Outgoing>();
        // 就绪后登记，这一次连接结束（任何一条返回路径）时随之摘掉
        let mut _registered: Option<Registered> = None;
        let mut host_info: Option<HostInfo> = None;
        // 被控端应答了 `initialize` 之后才有：那时知道它认不认得跨端工具
        let mut link: Option<Link> = None;
        // 在等被控端应答解绑；连接提前断开时随之丢掉，等的一方据此继续
        let mut unpairing: Option<tokio::sync::oneshot::Sender<()>> = None;
        let keepalive_interval = Duration::from_millis(self.keepalive_ms.load(Ordering::Relaxed));
        let keepalive = tokio::time::sleep(keepalive_interval);
        tokio::pin!(keepalive);
        loop {
            tokio::select! {
                incoming = channel.next() => match incoming? {
                    Incoming::Plain(message) => return Err(plain_failure(&message)),
                    Incoming::Sealed(message) => {
                        if message["id"] == INITIALIZE_ID && message.get("method").is_none() {
                            if let Some(result) = message.get("result") {
                                host_info = parse_host_info(result);
                                link = Some(self.peer.connect(
                                    &connection.user_id,
                                    server_id,
                                    &encode_key(&host_key),
                                    wire::declares_in(&result["capabilities"]),
                                ));
                            }
                        } else if message["id"] == UNPAIR_ID && message.get("method").is_none() {
                            if let Some(done) = unpairing.take() {
                                let _ = done.send(());
                            }
                            return Ok(());
                        } else if message["id"] == HOST_OPEN_ID && message.get("method").is_none() {
                            let methods: Vec<HostMethod> = match message.get("result") {
                                Some(result) => serde_json::from_value(result["methods"].clone())
                                    .map_err(|_| error("host-unsupported", "bad host/open reply"))?,
                                // 被控端还没有虚拟连接（第二步之前的版本）
                                None => return Err(error("host-unsupported", "the device cannot be controlled from a desktop")),
                            };
                            let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
                            self.connections.lock().insert(id, to_device.clone());
                            _registered = Some(Registered { controller: self, id });
                            keepalive.as_mut().reset(tokio::time::Instant::now() + keepalive_interval);
                            if events.send(Ok(ConnectEvent::Ready { connection: id, methods, host_info: host_info.clone() })).is_err() {
                                return Ok(());
                            }
                        } else if message["id"] == JOIN_COMPLETE_ID && message.get("method").is_none() {
                            // 被控端没受理（它那边已经按不共享收尾）时也当作没共享
                            let credential = self.account.upgrade().map_or(JoinKey::None, |account| {
                                account.parse_join_result(&message["result"])
                            });
                            if events.send(Ok(ConnectEvent::Joined { credential })).is_err() {
                                return Ok(());
                            }
                        } else if message["method"] == "host/frame" {
                            let frame = message["params"]["frame"].clone();
                            if events.send(Ok(ConnectEvent::Frame { frame })).is_err() {
                                return Ok(());
                            }
                        } else if let Some(replies) = link.as_mut().and_then(|link| link.receive(&message)) {
                            for reply in replies {
                                channel.send_sealed(&reply).await?;
                            }
                        }
                        // 其余（initialize 的应答、手机用的通知）用不上
                    }
                },
                Some(outgoing) = outgoing.recv() => match outgoing {
                    Outgoing::Frame(frame) => {
                        channel.send_sealed(&json!({ "method": "host/frame", "params": { "frame": frame } })).await?;
                        // 有业务上行帧即已刷新被控端 `stream.active_at`，重置空闲保活计时。
                        keepalive.as_mut().reset(tokio::time::Instant::now() + keepalive_interval);
                    }
                    // 等到应答再断开：被控端按连接认是谁在解绑，先断开它就认不出，解绑会落空
                    Outgoing::Unpair(done) => {
                        channel
                            .send_sealed(&json!({
                                "id": UNPAIR_ID,
                                "method": "remoteControl/device/unpair",
                                "params": {},
                            }))
                            .await?;
                        unpairing = Some(done);
                    }
                },
                () = &mut keepalive, if _registered.is_some() => {
                    // 仅在连接就绪且持续空闲时发无 id 加密通知刷新被控端 `stream.active_at`，
                    // 新旧版本被控端均会静默忽略该通知，避免 10 分钟空闲清理误断开。
                    channel.send_sealed(&json!({ "method": HOST_KEEPALIVE, "params": {} })).await?;
                    keepalive.as_mut().reset(tokio::time::Instant::now() + keepalive_interval);
                }
                messages = next_of(&mut link) => {
                    for message in messages {
                        channel.send_sealed(&message).await?;
                    }
                    keepalive.as_mut().reset(tokio::time::Instant::now() + keepalive_interval);
                }
                Ok(()) = account_changes.changed() => {
                    if self.connection().ok().map(|current| current.user_id).as_deref() != Some(&connection.user_id) {
                        return Err(error("disconnected", "the signed-in account changed"));
                    }
                }
                () = events.closed() => return Ok(()),
            }
        }
    }

    /// 控制端一侧的握手，见 [`crate::e2e`] 的模块说明。被控端要配对时推验证码，等到就绪或被拒。`pairing_key` 是添加码
    /// 派生的配对密钥（[`crate::join`]）：带着它时在 reveal 里出示证明，返回的布尔值是被控端在 ready 里的证明对不对得上。
    /// `known` 是记着的公钥：对不上、或没记过又没有添加码的证明时失败，见模块说明。
    /// 一并返回被控端的长期公钥：握手把它绑进了会话密钥，能走到就绪就说明对方持有它的私钥。
    async fn handshake(
        &self,
        socket: Socket,
        pairing_key: Option<Key>,
        known: Option<&str>,
        events: &mpsc::UnboundedSender<Result<ConnectEvent, RemoteError>>,
    ) -> Result<(Channel, bool, Key), RemoteError> {
        let failed = |_| error("handshake-failed", "no randomness");
        let key = self.key().await?;
        let eph = random_secret().map_err(failed)?;
        let nonce = random_secret().map_err(failed)?;
        // 被控端按清洗过的字段算握手哈希，这里发出去的就得是清洗过的
        let device_id = sanitize_device_field(&self.identity.installation_id);
        let device_name = sanitize_device_field(&self.identity.name);
        let client_static = public_key_of(&key);
        let commit = commitment(&public_key_of(&eph), &nonce);
        let (mut write, mut read) = socket.split();
        send_text(
            &mut write,
            &json!({
                "method": E2E_HELLO,
                "params": {
                    "version": E2E_VERSION,
                    "deviceId": device_id,
                    "deviceName": device_name,
                    "clientStatic": encode_key(&client_static),
                    "commitment": encode_key(&commit),
                    "features": [E2E_FEATURE_PAIRING_MISMATCH],
                },
            }),
        )
        .await?;
        let reply = tokio::time::timeout(HELLO_TIMEOUT, next_json(&mut read))
            .await
            .map_err(|_| error("handshake-failed", "no hello from the device"))??;
        if reply["method"] != E2E_HELLO {
            return Err(plain_failure(&reply));
        }
        let params = &reply["params"];
        let bad = |_| error("handshake-failed", "bad hello from the device");
        let transcript = Transcript {
            device_id,
            device_name,
            client_static,
            commitment: commit,
            desktop_static: decode_key(params.get("desktopStatic")).map_err(bad)?,
            desktop_eph: decode_key(params.get("desktopEph")).map_err(bad)?,
            desktop_nonce: decode_key(params.get("nonce")).map_err(bad)?,
            client_eph: public_key_of(&eph),
            client_nonce: nonce,
        };
        let host_key = encode_key(&transcript.desktop_static);
        // 带着添加码的等看过证明再说：重装过的机器公钥本来就会变
        if pairing_key.is_none() && known.is_some_and(|known| known != host_key) {
            return Err(identity_error("identity-changed", &host_key));
        }
        let keys = derive_client_session(&key, &eph, &transcript).map_err(bad)?;
        let mut reveal = json!({
            "clientEph": encode_key(&transcript.client_eph),
            "nonce": encode_key(&nonce),
        });
        if let Some(pairing_key) = &pairing_key {
            reveal[E2E_JOIN_PROOF] = json!(encode_key(&proof(
                pairing_key,
                &keys.binding,
                Side::Controller
            )));
        }
        send_text(
            &mut write,
            &json!({ "method": E2E_REVEAL, "params": reveal }),
        )
        .await?;
        let mut channel = Channel {
            write,
            read,
            sealer: FrameSealer::new(&keys.client_to_desktop, Direction::ClientToDesktop),
            opener: FrameOpener::new(&keys.desktop_to_client, Direction::DesktopToClient),
        };
        // 被控端说没受信任：把验证码交给界面。带着添加码时先等一会儿（见 JoinTiming::reply_grace）
        let paired = params["deviceTrusted"] != true;
        let mut code = paired.then_some(keys.verification_code);
        let grace = match pairing_key {
            Some(_) => self.timing.reply_grace,
            None => Duration::ZERO,
        };
        let hold = tokio::time::sleep(grace);
        tokio::pin!(hold);
        loop {
            tokio::select! {
                incoming = channel.next() => match incoming? {
                    Incoming::Plain(message) => return Err(plain_failure(&message)),
                    Incoming::Sealed(message) if message["method"] == E2E_READY => {
                        let joined = pairing_key.is_some_and(|pairing_key| {
                            decode_key(message["params"].get(E2E_JOIN_PROOF)).is_ok_and(|shown| {
                                same_bytes(&shown, &proof(&pairing_key, &keys.binding, Side::Host))
                            })
                        });
                        match known {
                            _ if joined => {}
                            Some(known) if known == host_key => {}
                            Some(_) => return Err(identity_error("identity-changed", &host_key)),
                            // 就绪是对方自己说的，不证明用户真在那台设备上输过验证码
                            None if paired => {
                                return Err(identity_error("identity-unconfirmed", &host_key));
                            }
                            None => return Err(identity_error("identity-unverified", &host_key)),
                        }
                        return Ok((channel, joined, transcript.desktop_static));
                    }
                    Incoming::Sealed(_) => {}
                },
                () = &mut hold, if code.is_some() => {
                    if let Some(code) = code.take() {
                        let _ = events.send(Ok(ConnectEvent::Pairing { code }));
                    }
                }
            }
        }
    }
}

/// 跨端工具要发的消息；还没有 [`Link`] 时一直等着。
async fn next_of(link: &mut Option<Link>) -> Vec<Value> {
    match link {
        Some(link) => link.next().await,
        None => std::future::pending().await,
    }
}

/// 握手阶段或之后的明文消息：`e2e/error` 带着被控端给的码，其余都按握手失败。
fn plain_failure(message: &Value) -> RemoteError {
    match (
        message["method"].as_str(),
        message["params"]["code"].as_str(),
    ) {
        (Some(E2E_ERROR), Some(code)) => e2e_error(code),
        _ => error(
            "handshake-failed",
            format!(
                "unexpected message from the device (method={:?})",
                message.get("method")
            ),
        ),
    }
}

async fn send_text(
    write: &mut SplitSink<Socket, Message>,
    message: &Value,
) -> Result<(), RemoteError> {
    write
        .send(Message::Text(message.to_string().into()))
        .await
        .map_err(|failure| error("disconnected", failure.to_string()))
}

/// 下一条 JSON 文本消息；连接关掉时是断开。
async fn next_json(read: &mut SplitStream<Socket>) -> Result<Value, RemoteError> {
    loop {
        match read.next().await {
            Some(Ok(Message::Text(text))) => {
                if let Ok(message) = serde_json::from_str::<Value>(&text) {
                    return Ok(message);
                }
            }
            Some(Ok(Message::Close(frame))) => {
                let reason = frame.map_or_else(String::new, |frame| {
                    format!("{} {}", frame.code, frame.reason)
                });
                return Err(error("disconnected", reason));
            }
            Some(Ok(_)) => {}
            Some(Err(failure)) => return Err(error("disconnected", failure.to_string())),
            None => return Err(error("disconnected", "the connection closed")),
        }
    }
}

impl Channel {
    async fn send_sealed(&mut self, message: &Value) -> Result<(), RemoteError> {
        let frame = self
            .sealer
            .seal(message.to_string().as_bytes())
            .map_err(|failure| error("handshake-failed", failure.to_string()))?;
        send_text(
            &mut self.write,
            &json!({ "method": E2E_MSG, "params": frame }),
        )
        .await
    }

    /// 下一条消息：加密帧解开（中转重发的重复帧跳过），其余原样。解不开按握手失败结束。
    async fn next(&mut self) -> Result<Incoming, RemoteError> {
        loop {
            let message = next_json(&mut self.read).await?;
            if message["method"] != E2E_MSG {
                return Ok(Incoming::Plain(message));
            }
            let opened = self
                .opener
                .open(&message["params"])
                .map_err(|failure| error("handshake-failed", failure.to_string()))?;
            if let Some(plaintext) = opened {
                let message = serde_json::from_slice(&plaintext)
                    .map_err(|failure| error("handshake-failed", failure.to_string()))?;
                return Ok(Incoming::Sealed(message));
            }
        }
    }
}

/// 解析被控端 `initialize` 返回的环境信息；老版本只返回 `userAgent: "FtAi Desktop/<ver>"` 时兜底提取版本号。
fn parse_host_info(result: &Value) -> Option<HostInfo> {
    if let Some(info) = result.get("hostInfo")
        && let Ok(parsed) = serde_json::from_value::<HostInfo>(info.clone())
    {
        return Some(parsed);
    }
    let version = result
        .get("userAgent")
        .and_then(Value::as_str)
        .and_then(|ua| ua.rsplit_once('/'))
        .map(|(_, ver)| ver.trim())
        .filter(|ver| !ver.is_empty())?;
    Some(HostInfo {
        app_version: version.to_owned(),
        ..HostInfo::default()
    })
}

/// 将服务端返回的时间戳统一解析为 UTC 毫秒时间戳：兼容毫秒整数、秒整数与 RFC3339 字符串。
fn parse_timestamp_millis(value: &Value) -> Option<u64> {
    if let Some(number) = value.as_u64() {
        return Some(if number < 10_000_000_000 {
            number.saturating_mul(1000)
        } else {
            number
        });
    }
    let text = value.as_str()?.trim();
    if text.is_empty() {
        return None;
    }
    if let Ok(number) = text.parse::<u64>() {
        return Some(if number < 10_000_000_000 {
            number.saturating_mul(1000)
        } else {
            number
        });
    }
    parse_rfc3339_millis(text)
}

/// 解析常见的 RFC3339 / ISO8601 时间串（如 `2026-11-28T10:30:00Z`、`2026-11-28T18:30:00.123+08:00`）。
fn parse_rfc3339_millis(text: &str) -> Option<u64> {
    let bytes = text.as_bytes();
    if bytes.len() < 20 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    if !matches!(bytes[10], b'T' | b't' | b' ') || bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    let year: i64 = text[0..4].parse().ok()?;
    let month: u32 = text[5..7].parse().ok()?;
    let day: u32 = text[8..10].parse().ok()?;
    let hour: i64 = text[11..13].parse().ok()?;
    let minute: i64 = text[14..16].parse().ok()?;
    let second: i64 = text[17..19].parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    let mut rest = &text[19..];
    let mut millis: i64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits = after_dot.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 {
            return None;
        }
        let frac = &after_dot[..digits.min(3)];
        let parsed: i64 = frac.parse().ok()?;
        millis = match frac.len() {
            1 => parsed * 100,
            2 => parsed * 10,
            _ => parsed,
        };
        rest = &after_dot[digits..];
    }
    let offset_secs: i64 = if rest.eq_ignore_ascii_case("Z") {
        0
    } else if rest.len() == 6
        && matches!(rest.as_bytes()[0], b'+' | b'-')
        && rest.as_bytes()[3] == b':'
    {
        let sign = if rest.as_bytes()[0] == b'+' { 1 } else { -1 };
        let oh: i64 = rest[1..3].parse().ok()?;
        let om: i64 = rest[4..6].parse().ok()?;
        if oh > 23 || om > 59 {
            return None;
        }
        sign * (oh * 3600 + om * 60)
    } else {
        return None;
    };
    // Howard Hinnant 的公历天数公式（1970-01-01 为 0）
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = month as i64;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let total_secs = days * 86_400 + hour * 3600 + minute * 60 + second - offset_secs;
    if total_secs < 0 {
        return None;
    }
    Some((total_secs as u64).saturating_mul(1000) + millis as u64)
}
