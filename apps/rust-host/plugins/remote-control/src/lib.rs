//! 远程控制，照 0.12 的 `@ftai/plugin-remote-control`（翻译自旧版 Rust 的 `app-server-transport` remote control 与
//! `remoteControl/*` 方法）：手机端（FtAi 小程序）经 ft-ai-server 在这台电脑上新建或继续对话。
//!
//! 分层：[`relay`] 是到服务端的长连接（登记、心跳、重连），[`clients`] 是长连接上的虚拟客户端（信封协议 v3 的序号、确认、
//! 重发与切片，帧的格式在 [`envelope`]），[`rpc`] 是手机能调的方法（含虚拟的宿主协议连接 `host/open`），[`desktop`] 是这些方法在宿主上的操作，
//! [`translate`] 把会话事件翻成手机认的通知，[`interactions`] 是审批与提问在手机端的形状，[`e2e`] 是每条流的端到端加密，
//! [`pairing`] 是已配对手机的名单与等本机确认的请求，[`switch`] 是开关（「功能与插件」里的这一行）与配对方式，[`hub`] 把它们
//! 接在一起，[`service`] 管连接条件、桌面端的加密身份与界面看的状态。
//!
//! - 宿主协议命名空间 `ftaiRemoteControl`（同 0.12 的 remote），参数按名字：`watch`（流，先推一份状态，之后每次变化推一份）、
//!   `turnOn {pairing}`（存下配对方式并打开这一行的开关）、`turnOff`（关上它）、`setPairing {pairing}`（配对方式，关着时
//!   也能改；`pairing` 是 `required` 或 `none`）、
//!   `setPermissionMode {mode}`、`respondPairing {requestId, code}`（`code` 为 null 表示拒绝，返回 [`pairing::PairingAnswer`]）、
//!   `revokeDevice {deviceId}`、`entryCode`。错误码 `ftai-remote-control/{signed-out, not-enrolled, request-failed}` 同 0.12。
//!   这个命名空间只在本机的宿主协议上，手机经中转调不到。
//! - 当控制端（[`controller`]）：`devices`（同账号登记的被控端）、`deleteDevice {serverId}`（注销同账号下的离线/测试设备登记）、
//!   `connect {serverId}`（流：配对验证码、就绪、被控端的帧，断开或失败时以错误结束）、`send {connection, frame}`（发一帧给就绪的连接）。
//!   对方的身份要用户确认（[`host_keys`]）：`trustHostKey {serverId, hostKey}` 记下、`forgetHostKey {serverId}` 忘掉。
//! - 用添加码接入新机器（[`join`]）：桌面端一侧是 `startJoin`（生成添加码并登记）、`watchJoin {joinId}`（流：跟到新机器
//!   上线），之后 `connect` 带上 `joinId` 与 `shareCredential`（是否把本机附加凭据共享给它）；新机器一侧是 `join {joinCode}`（命令行的 `ftai setup --join`：
//!   发起挂在那次添加上的设备登录并备好自动配对），进展在 `watch` 状态的 `join` 里。错误码多一个 `join-code-invalid`。
//! - 跨端工具（[`peer`]）：当控制端时把本机插件的能力共享给连着的被控端，当被控端时把它们登记成本机会话能用的工具。界面用
//!   `watchPeerTools`（流：本机能力、各设备的共享情况、最近的调用）、`setPeerShare {serverId, capabilityId, enabled}` 与
//!   `forgetPeer {serverId}`（移除设备时把授权一起删掉）。
//! - 界面一半随插件运行时分发（宿主入口的 `bundled_ts_plugins`）；连接条件见 [`service`]。

pub mod api;
pub mod attachments;
pub mod clients;
pub mod controller;
pub mod desktop;
pub mod e2e;
pub mod envelope;
mod health;
pub mod host_keys;
pub mod hub;
pub mod interactions;
pub mod join;
pub mod pairing;
pub mod peer;
pub mod relay;
pub mod rpc;
pub mod service;
pub mod switch;
pub mod translate;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::Duration;

use ftai_agent::attachments::{ATTACHMENTS, AttachmentStore};
use ftai_agent::engine::Engine;
use ftai_agent::peer_capabilities::PEER_CAPABILITIES;
use ftai_agent::remote::ENGINE;
use ftai_ext::{
    AssistantStream, AssistantStreamPoint, SessionEventNotice, SessionEventPoint, StreamFrame,
};
use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_plugin_credentials_keyring::{CREDENTIAL_STORE, CREDENTIALS, StoreState};
use ftai_plugin_ftai_account::{FTAI_ACCOUNT, UserChanged};
use ftai_plugin_sessions::FTAI_SESSIONS;
use ftai_plugin_workspace::WORKSPACE_REGISTRY;
use ftai_remote::{REMOTE, RemoteError};
use ftai_storage::Domain;
use serde::Deserialize;
use tokio::sync::watch;

use crate::api::DesktopIdentity;
use crate::clients::StreamSecurity;
use crate::controller::{Controller, Joining};
use crate::desktop::EngineDesktop;
use crate::host_keys::HostKeys;
use crate::hub::Hub;
use crate::join::Invitation;
use crate::peer::consumer::{PeerChannel, PeerConsumer};
use crate::peer::provider::PeerProvider;
use crate::peer::shares::PeerShares;
use crate::relay::{Relay, RelayTiming};
use crate::rpc::{Desktop, PermissionMode};
use crate::service::{
    Account, DOMAIN, Global, PhoneSecurity, RemoteControl, RemoteControlState, Shared,
    pairing_registry,
};
use crate::switch::{PairingMode, PairingStore};

/// 组合名：宿主按它组合这个插件，「功能与插件」里这一行的开关也按它订阅、设置（`ftai_ext::switch`）。
pub const NAME: &str = "remote-control";

/// 远程控制服务。
pub const FTAI_REMOTE_CONTROL: ServiceKey<RemoteControl> = ServiceKey::new("ftaiRemoteControl");

/// 多久检查一次空闲的手机端（旧版 30 秒）。
const SWEEP_INTERVAL: Duration = Duration::from_secs(30);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config {
    /// 宿主数据目录（`FTAI_HOST_HOME`）：白名单结果与手机建的会话在 `storages/ftai_remote_control.json`，已配对的手机在
    /// `storages/ftai_remote_control_devices.json`。
    home: PathBuf,
    /// 安装标识文件，与旧版共用（`$FTAI_HOME/installation_id`）。
    installation_id_path: PathBuf,
    /// 登记时报给服务端的应用版本（主进程给的）。
    #[serde(default)]
    app_version: Option<String>,
    /// 无人值守（命令行安装的宿主）：这一行的开关开着、已登录就连，不要求宿主有客户端连着（见 [`service`]）。
    #[serde(default)]
    unattended: bool,
}

#[derive(Deserialize)]
struct ModeParams {
    mode: String,
}

#[derive(Deserialize)]
struct PairingParams {
    pairing: PairingMode,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectParams {
    server_id: String,
    /// 这台设备是刚用添加码接进来的（`startJoin` 给的编号）：握手时出示证明，免人工配对。
    #[serde(default)]
    join_id: Option<String>,
    /// 带着 `joinId` 时：双方的证明都对上之后，是否把本机附加凭据共享给它。
    #[serde(default)]
    share_credential: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteDeviceParams {
    server_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrustHostKeyParams {
    server_id: String,
    host_key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForgetHostKeyParams {
    server_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerShareParams {
    server_id: String,
    capability_id: String,
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForgetPeerParams {
    server_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JoinParams {
    join_code: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JoinIdParams {
    join_id: String,
}

#[derive(Deserialize)]
struct SendParams {
    connection: u64,
    frame: serde_json::Value,
}

#[derive(Deserialize)]
struct ConnectionParams {
    connection: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RespondParams {
    request_id: String,
    /// 本机用户输入的验证码；null 表示拒绝。
    code: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevokeParams {
    device_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DisconnectParams {
    connection_id: u64,
}

/// 小写的连字符 UUID（`crypto.randomUUID()` 的写法；校验时大小写都认，同 0.12）。
fn is_uuid(text: &str) -> bool {
    text.len() == 36
        && text.char_indices().all(|(index, c)| match index {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_hexdigit(),
        })
}

/// 读出或新建安装标识：文件里是合法的 UUID 就沿用（与旧版共用），否则新建一个写回去。
fn installation_id(path: &Path) -> anyhow::Result<String> {
    let existing = std::fs::read_to_string(path).unwrap_or_default();
    let existing = existing.trim();
    if is_uuid(existing) {
        return Ok(existing.to_owned());
    }
    let created = uuid::Uuid::new_v4().to_string();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, &created)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o644))?;
    }
    Ok(created)
}

fn register_remote(ctx: &Context, service: &Arc<RemoteControl>) -> anyhow::Result<()> {
    let remote = ctx
        .get(REMOTE)
        .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
    let gone = || RemoteError::internal("the remote control service is gone");
    let weak = Arc::downgrade(service);
    remote.stream(ctx, "ftaiRemoteControl.watch", move |(): ()| {
        let watching = (weak.clone(), service_changes(&weak), true);
        // 第一份等登录恢复完再推：恢复之前的状态里还没有登录态带来的连接
        futures::stream::unfold(watching, |(service, mut changes, first)| async move {
            if first {
                service.upgrade()?.restored().await;
                changes.borrow_and_update();
            } else {
                changes.changed().await.ok()?;
            }
            let state: RemoteControlState = service.upgrade()?.state();
            Some((Ok::<_, RemoteError>(state), (service, changes, false)))
        })
    })?;
    let weak = Arc::downgrade(service);
    remote.call(
        ctx,
        "ftaiRemoteControl.turnOn",
        move |params: PairingParams| {
            let service = weak.upgrade();
            async move {
                service
                    .ok_or_else(gone)?
                    .turn_on(params.pairing)
                    .map_err(RemoteError::from)
            }
        },
    )?;
    let weak = Arc::downgrade(service);
    remote.call(ctx, "ftaiRemoteControl.join", move |params: JoinParams| {
        let service = weak.upgrade();
        async move { service.ok_or_else(gone)?.join(&params.join_code).await }
    })?;
    let weak = Arc::downgrade(service);
    remote.call(ctx, "ftaiRemoteControl.turnOff", move |(): ()| {
        let service = weak.upgrade();
        async move {
            service
                .ok_or_else(gone)?
                .turn_off()
                .map_err(RemoteError::from)
        }
    })?;
    let weak = Arc::downgrade(service);
    remote.call(
        ctx,
        "ftaiRemoteControl.setPairing",
        move |params: PairingParams| {
            let service = weak.upgrade();
            async move {
                service
                    .ok_or_else(gone)?
                    .set_pairing(params.pairing)
                    .map_err(RemoteError::from)
            }
        },
    )?;
    let weak = Arc::downgrade(service);
    remote.call(
        ctx,
        "ftaiRemoteControl.setPermissionMode",
        move |params: ModeParams| {
            let service = weak.upgrade();
            async move {
                // 认不出的模式不理（同 0.12）
                if let (Some(service), Some(mode)) = (service, PermissionMode::parse(&params.mode))
                {
                    service.set_permission_mode(mode);
                }
                Ok(())
            }
        },
    )?;
    let weak = Arc::downgrade(service);
    remote.call(
        ctx,
        "ftaiRemoteControl.respondPairing",
        move |params: RespondParams| {
            let service = weak.upgrade();
            async move {
                service
                    .ok_or_else(gone)?
                    .respond_pairing(&params.request_id, params.code.as_deref())
                    .map_err(RemoteError::from)
            }
        },
    )?;
    let weak = Arc::downgrade(service);
    remote.call(
        ctx,
        "ftaiRemoteControl.revokeDevice",
        move |params: RevokeParams| {
            let service = weak.upgrade();
            async move {
                service
                    .ok_or_else(gone)?
                    .revoke_device(&params.device_id)
                    .map_err(RemoteError::from)
            }
        },
    )?;
    let weak = Arc::downgrade(service);
    remote.call(
        ctx,
        "ftaiRemoteControl.disconnectConnection",
        move |params: DisconnectParams| {
            let service = weak.upgrade();
            async move {
                Ok::<_, RemoteError>(
                    service
                        .ok_or_else(gone)?
                        .disconnect_connection(params.connection_id),
                )
            }
        },
    )?;
    let weak = Arc::downgrade(service);
    remote.call(ctx, "ftaiRemoteControl.entryCode", move |(): ()| {
        let service = weak.upgrade();
        async move { service.ok_or_else(gone)?.entry_code().await }
    })?;
    let weak = Arc::downgrade(service);
    let engine = ctx
        .get(ENGINE)
        .ok_or_else(|| anyhow::anyhow!("agent engine is not provided"))?;
    remote.call(
        ctx,
        "session.importRemoteAttachment",
        move |params: attachments::ImportAttachmentParams| {
            let service = weak.upgrade();
            let engine = engine.clone();
            async move {
                let service = service.ok_or_else(gone)?;
                attachments::import_remote_attachment(&service, &engine, params).await
            }
        },
    )?;
    remote.open_to_controllers(&["session.importRemoteAttachment"])?;
    Ok(())
}

/// 当控制端用的方法（见模块说明）。
fn register_controller(
    ctx: &Context,
    controller: &Arc<Controller>,
    store: &Arc<AttachmentStore>,
) -> anyhow::Result<()> {
    let remote = ctx
        .get(REMOTE)
        .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
    let gone = || RemoteError::internal("the remote control service is gone");
    // 方法只拿弱引用，控制端由插件作用域持有：插件停用时随作用域释放，连着的被控端随之断开
    ctx.hold(controller.clone());
    let weak = Arc::downgrade(controller);
    remote.call(ctx, "ftaiRemoteControl.devices", move |(): ()| {
        let controller = weak.upgrade();
        async move { controller.ok_or_else(gone)?.devices().await }
    })?;
    let weak = Arc::downgrade(controller);
    remote.call(
        ctx,
        "ftaiRemoteControl.deleteDevice",
        move |params: DeleteDeviceParams| {
            let controller = weak.upgrade();
            async move {
                controller
                    .ok_or_else(gone)?
                    .delete_device(&params.server_id)
                    .await
            }
        },
    )?;
    let weak = Arc::downgrade(controller);
    remote.call(
        ctx,
        "ftaiRemoteControl.trustHostKey",
        move |params: TrustHostKeyParams| {
            let controller = weak.upgrade();
            async move {
                controller
                    .ok_or_else(gone)?
                    .trust_host_key(&params.server_id, &params.host_key)
            }
        },
    )?;
    let weak = Arc::downgrade(controller);
    remote.call(
        ctx,
        "ftaiRemoteControl.forgetHostKey",
        move |params: ForgetHostKeyParams| {
            let controller = weak.upgrade();
            async move {
                controller
                    .ok_or_else(gone)?
                    .forget_host_key(&params.server_id)
            }
        },
    )?;
    let weak = Arc::downgrade(controller);
    remote.stream(
        ctx,
        "ftaiRemoteControl.connect",
        move |params: ConnectParams| match weak.upgrade() {
            Some(controller) => {
                let joining = params.join_id.map(|join_id| Joining {
                    join_id,
                    share_credential: params.share_credential,
                });
                futures::StreamExt::boxed(controller.connect(params.server_id, joining))
            }
            None => futures::StreamExt::boxed(futures::stream::once(async move { Err(gone()) })),
        },
    )?;
    let weak = Arc::downgrade(controller);
    remote.call(ctx, "ftaiRemoteControl.startJoin", move |(): ()| {
        let controller = weak.upgrade();
        async move { controller.ok_or_else(gone)?.start_join().await }
    })?;
    let weak = Arc::downgrade(controller);
    remote.stream(
        ctx,
        "ftaiRemoteControl.watchJoin",
        move |params: JoinIdParams| match weak.upgrade() {
            Some(controller) => futures::StreamExt::boxed(controller.watch_join(params.join_id)),
            None => futures::StreamExt::boxed(futures::stream::once(async move { Err(gone()) })),
        },
    )?;
    let weak = Arc::downgrade(controller);
    remote.call(ctx, "ftaiRemoteControl.send", move |params: SendParams| {
        let controller = weak.upgrade();
        async move {
            controller
                .ok_or_else(gone)?
                .send(params.connection, params.frame)
        }
    })?;
    let weak = Arc::downgrade(controller);
    remote.call(
        ctx,
        "ftaiRemoteControl.unpair",
        move |params: ConnectionParams| {
            let controller = weak.upgrade();
            async move { controller.ok_or_else(gone)?.unpair(params.connection).await }
        },
    )?;
    let weak = Arc::downgrade(controller);
    let store = store.clone();
    remote.call(
        ctx,
        "ftaiRemoteControl.prepareRemoteAttachments",
        move |params: attachments::PrepareRemoteAttachmentsParams| {
            let controller = weak.upgrade();
            let store = store.clone();
            async move {
                let controller = controller.ok_or_else(gone)?;
                attachments::prepare_remote_attachments(&controller, &store, params).await
            }
        },
    )?;
    let weak = Arc::downgrade(controller);
    remote.call(
        ctx,
        "ftaiRemoteControl.cleanupRemoteAttachments",
        move |params: attachments::CleanupRemoteAttachmentsParams| {
            let controller = weak.upgrade();
            async move {
                let controller = controller.ok_or_else(gone)?;
                attachments::cleanup_remote_attachments(&controller, params).await
            }
        },
    )?;
    Ok(())
}

/// 共享本机能力用的方法（见模块说明）。
fn register_peer(ctx: &Context, provider: &Arc<PeerProvider>) -> anyhow::Result<()> {
    let remote = ctx
        .get(REMOTE)
        .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
    let gone = || RemoteError::internal("the remote control service is gone");
    let weak = Arc::downgrade(provider);
    remote.stream(ctx, "ftaiRemoteControl.watchPeerTools", move |(): ()| {
        let mut changes = match weak.upgrade() {
            Some(provider) => provider.subscribe(),
            None => watch::Sender::new(0).subscribe(),
        };
        // 头一份不等变化
        changes.mark_changed();
        futures::stream::unfold(
            (weak.clone(), changes),
            |(provider, mut changes)| async move {
                changes.changed().await.ok()?;
                let state = provider.upgrade()?.state();
                Some((Ok::<_, RemoteError>(state), (provider, changes)))
            },
        )
    })?;
    let weak = Arc::downgrade(provider);
    remote.call(
        ctx,
        "ftaiRemoteControl.setPeerShare",
        move |params: PeerShareParams| {
            let provider = weak.upgrade();
            async move {
                provider.ok_or_else(gone)?.set_share(
                    &params.server_id,
                    &params.capability_id,
                    params.enabled,
                )
            }
        },
    )?;
    let weak = Arc::downgrade(provider);
    remote.call(
        ctx,
        "ftaiRemoteControl.forgetPeer",
        move |params: ForgetPeerParams| {
            let provider = weak.upgrade();
            async move { provider.ok_or_else(gone)?.forget(&params.server_id) }
        },
    )?;
    Ok(())
}

fn service_changes(service: &Weak<RemoteControl>) -> watch::Receiver<u64> {
    match service.upgrade() {
        Some(service) => service.shared.subscribe(),
        // 服务已经撤销：给一个马上结束的
        None => watch::Sender::new(0).subscribe(),
    }
}

/// 把集线器接到 Agent 核心：会话事件、助手流，以及有会话被手机看着时的审批与提问。`changes` 是服务的变化通知
/// （被看着的会话变了也在其中）。
pub fn connect_core<D: Desktop>(
    ctx: &Context,
    hub: &Arc<Hub<D>>,
    engine: &Arc<Engine>,
    changes: watch::Receiver<u64>,
) {
    let watching = Arc::downgrade(hub);
    ctx.on::<SessionEventPoint, _, _>(move |notice: SessionEventNotice| {
        if let Some(hub) = watching.upgrade() {
            hub.session_event(&notice.session_id, &notice.event);
        }
        async {}
    });
    let watching = Arc::downgrade(hub);
    ctx.on::<AssistantStreamPoint, _, _>(move |stream: AssistantStream| {
        if let Some(hub) = watching.upgrade()
            && let StreamFrame::Chunk {
                attempt_id,
                index,
                turn,
                step,
                chunk,
                ..
            } = &stream.frame
            && ftai_agent::turn::is_interface_chunk(chunk)
        {
            hub.stream_frame(
                &stream.agent.id,
                attempt_id,
                Some(*index),
                *turn,
                *step,
                chunk,
            );
        }
        async {}
    });
    ctx.spawn(route_interactions(
        Arc::downgrade(hub),
        Arc::downgrade(engine),
        changes,
    ));
}

/// 换人或退出：断开所有手机端，按新账号重新登记；以上一个账号连着的被控端也断开。
fn register_user_changed(
    ctx: &Context,
    service: &Arc<RemoteControl>,
    controller: &Arc<Controller>,
) {
    let (weak, controller) = (Arc::downgrade(service), Arc::downgrade(controller));
    ctx.on::<UserChanged, _, _>(move |_user: Option<String>| {
        if let Some(service) = weak.upgrade() {
            service.user_changed();
        }
        if let Some(controller) = controller.upgrade() {
            controller.user_changed();
        }
        async {}
    });
}

/// 凭据存不下时断开并停在那里；又能用了先重读身份，再连。
async fn follow_credentials(
    mut states: watch::Receiver<StoreState>,
    service: Weak<RemoteControl>,
    phone: Arc<PhoneSecurity>,
) {
    let mut saved = true;
    loop {
        let now = *states.borrow_and_update() == StoreState::Saved;
        if now != saved {
            saved = now;
            if saved {
                phone.reload().await;
            }
            let Some(service) = service.upgrade() else {
                return;
            };
            service.set_credentials_saved(saved);
        }
        if states.changed().await.is_err() {
            return;
        }
    }
}

/// 有会话被手机看着时订阅核心的审批与提问，转给集线器；没有时退订：核心在没人订阅时按没人应答处理，不因为这里订阅着
/// 就一直等。
async fn route_interactions<D: Desktop>(
    hub: Weak<Hub<D>>,
    engine: Weak<Engine>,
    mut changes: watch::Receiver<u64>,
) {
    let watched = |hub: &Weak<Hub<D>>| {
        hub.upgrade()
            .is_some_and(|hub| !hub.watched_session_ids().is_empty())
    };
    loop {
        while !watched(&hub) {
            if changes.changed().await.is_err() {
                return;
            }
        }
        let Some(mut items) = engine.upgrade().map(|engine| engine.interactions().watch()) else {
            return;
        };
        loop {
            tokio::select! {
                item = items.recv() => {
                    let (Some(item), Some(hub)) = (item, hub.upgrade()) else {
                        return;
                    };
                    hub.interaction(&item);
                }
                changed = changes.changed() => {
                    if changed.is_err() {
                        return;
                    }
                    if !watched(&hub) {
                        break;
                    }
                }
            }
        }
    }
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new(NAME, |ctx: Context, config: Config| async move {
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agent engine is not provided"))?;
        let store = ctx
            .get(ATTACHMENTS)
            .ok_or_else(|| anyhow::anyhow!("attachment store is not provided"))?;
        let registry = ctx
            .get(WORKSPACE_REGISTRY)
            .ok_or_else(|| anyhow::anyhow!("workspace registry is not provided"))?;
        let side_chats = ctx
            .get(FTAI_SESSIONS)
            .ok_or_else(|| anyhow::anyhow!("ftai sessions is not provided"))?;
        let account = ctx
            .get(FTAI_ACCOUNT)
            .ok_or_else(|| anyhow::anyhow!("ftai account is not provided"))?;
        let credentials = ctx
            .get(CREDENTIALS)
            .ok_or_else(|| anyhow::anyhow!("credentials is not provided"))?;
        let app_version = config.app_version.unwrap_or_default();
        // 系统与架构用 Rust 的名字（macos、aarch64），0.12 特意对齐过旧版
        let identity = DesktopIdentity {
            installation_id: installation_id(&config.installation_id_path)?,
            name: gethostname::gethostname()
                .to_string_lossy()
                .trim()
                .to_owned(),
            os: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            app_version: app_version.clone(),
        };
        let storages = ftai_storage::storages_dir(&config.home);
        let domain = Domain::open(&storages, DOMAIN, Global::default())?;
        let shared = Shared::new(domain, PairingStore::open(&storages)?);
        let account = Arc::downgrade(&account) as Weak<dyn Account>;
        let pairing = pairing_registry(&storages, account.clone(), shared.clone())?;
        let capabilities = ctx
            .get(PEER_CAPABILITIES)
            .ok_or_else(|| anyhow::anyhow!("peer capabilities is not provided"))?;
        let provider =
            PeerProvider::new(capabilities, PeerShares::open(&storages)?, account.clone());
        ctx.spawn(provider.follow_capabilities());
        let controller = Controller::new(
            ctx.clone(),
            account.clone(),
            identity.clone(),
            credentials.clone(),
            controller::JoinTiming::default(),
            provider.clone(),
            HostKeys::open(&storages)?,
        )?;
        let consumer = PeerConsumer::new(ctx.clone(), engine.registry().clone());
        consumer.guard_calls(&engine);
        // 启动时就读出桌面端身份：读不出时不起插件，免得第一次握手拿新身份覆盖掉它
        let invitation = Arc::new(Invitation::default());
        let security = PhoneSecurity::load(
            ctx.clone(),
            credentials,
            pairing.clone(),
            shared.clone(),
            account.clone(),
            invitation.clone(),
        )
        .await?;
        let desktop = Arc::new(
            EngineDesktop::new(
                ctx.clone(),
                &engine,
                &registry,
                &side_chats,
                account.clone(),
                shared.clone(),
                app_version,
            )
            .with_unattended(config.unattended)
            .with_peer_tools(consumer.clone()),
        );
        let relay = Relay::new(RelayTiming::default());
        let sink = relay.clone();
        let phone = Arc::new(security);
        let security: Arc<dyn StreamSecurity> = phone.clone();
        let hub = Hub::new(desktop, Some(security), move |envelope| sink.send(envelope));
        consumer.connect(Arc::downgrade(&(hub.clone() as Arc<dyn PeerChannel>)));
        let service = RemoteControl::new(
            ctx.clone(),
            shared.clone(),
            identity,
            account,
            hub.clone(),
            relay,
            pairing,
            invitation,
            config.unattended,
        )?;
        ctx.provide(FTAI_REMOTE_CONTROL, service.clone())?;
        register_remote(&ctx, &service)?;
        register_controller(&ctx, &controller, &store)?;
        register_peer(&ctx, &provider)?;
        register_user_changed(&ctx, &service, &controller);
        connect_core(&ctx, &hub, &engine, shared.subscribe());
        let sweeping = Arc::downgrade(&hub);
        ctx.spawn(async move {
            let mut sweep = tokio::time::interval(SWEEP_INTERVAL);
            loop {
                sweep.tick().await;
                let Some(hub) = sweeping.upgrade() else {
                    return;
                };
                hub.sweep();
            }
        });
        // 无人值守时自己拿着分级（presence::hold），不跟随它
        if !config.unattended {
            let following = Arc::downgrade(&service);
            ftai_ext::presence::follow(&ctx, ftai_ext::presence::Tier::attended, move |attended| {
                if let Some(service) = following.upgrade() {
                    service.set_attended(attended);
                }
                async {}
            });
        }
        if let Some(store) = ctx.get(CREDENTIAL_STORE) {
            ctx.spawn(follow_credentials(
                store.subscribe(),
                Arc::downgrade(&service),
                phone,
            ));
        }
        ctx.spawn(service.clone().connect_when_restored());
        let disposing = Arc::downgrade(&service);
        ctx.effect(move || {
            if let Some(service) = disposing.upgrade() {
                service.dispose();
            }
        });
        Ok(())
    })
    .inject(&[
        ENGINE.name(),
        PEER_CAPABILITIES.name(),
        ATTACHMENTS.name(),
        REMOTE.name(),
        WORKSPACE_REGISTRY.name(),
        FTAI_SESSIONS.name(),
        FTAI_ACCOUNT.name(),
        CREDENTIALS.name(),
    ])
}
