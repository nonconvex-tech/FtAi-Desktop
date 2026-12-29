//! 远程控制服务本身，照 0.12 index.ts 的 `FtaiRemoteControl`：
//!
//! - 连接条件：插件在、「功能与插件」里这一行的开关开着、已登录。
//!   插件常驻，开关由宿主记着（`ftai_ext::switch`，见 [`crate::switch`]）：服务跟随它，别处（「功能与插件」页、命令行）拨了
//!   也当场连接或断开；`turnOn`、`turnOff` 改的是同一个开关。
//!   桌面端另要求宿主有客户端连着（`ftai_ext::presence`）：退出应用后不能被控制，有人连上时再连。命令行安装的宿主
//!   （插件配置的 `unattended`）不要求，并在连着时拿着 `presence::hold`，宿主没有客户端也按有人在用运行：审批与提问照常发给
//!   手机，定时任务等照常。
//! - 配对方式（[`crate::switch::PairingMode`]）：要配对时见最后一条；不要配对时同账号的设备握手后直接就绪，不记进已配对名单。
//!   改成要配对时断开此刻连着、不在名单里的设备，它们重新握手时走配对；改成不要配对在下一次握手生效。
//! - 换人或退出时断开全部手机端，按新账号重新登记。
//! - 桌面端标识沿用旧版的 `$FTAI_HOME/installation_id`，服务端给的桌面端 id 因此不变，手机里记着的桌面端照样能用。
//! - 默认权限模式存在界面的偏好里：界面启动与切换时经 `setPermissionMode` 告诉这里，手机改了经 `watch` 推回界面。无人值守的
//!   宿主没有界面，自己存在 `storages/ftai_remote_control_permission.json`，从没设过时是替我审批；手机发消息时按它设置所在的对话。
//! - 端到端加密与设备配对（[`crate::e2e`]、[`crate::pairing`]）：中转服务端只转发密文；新手机第一次连接要在本机核对验证码
//!   并允许（`respondPairing`），已配对的手机按账号存在 `storages/ftai_remote_control_devices.json`，可以移除
//!   （`revokeDevice`；移除时不在线的手机下次连上来被告知已移除）。桌面端的长期私钥在凭据里（`FTAI_REMOTE_CONTROL_E2E_KEY`，与 0.12 同一条目），第一次有手机握手时
//!   才生成；私钥丢失或变化后，配对过的手机会提示「这台电脑的身份已变化」并要求重新配对。

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ftai_framework::Context;
use ftai_plugin_credentials_keyring::store::StoreUnusable;
use ftai_plugin_credentials_keyring::{CredentialProvider, CredentialRef};
use ftai_plugin_ftai_account::FtaiAccount;
use ftai_plugin_ftai_account::extension::JoinCredentialOutcome;
use ftai_plugin_ftai_account::types::{
    DeviceEnrollment, DeviceEnrollmentStatus, DeviceSignInStart, FtaiConnection,
};
use ftai_plugin_network::FTAI_NETWORK;
use ftai_remote::RemoteError;
use ftai_storage::{Domain, DomainSpec};
use futures::future::BoxFuture;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;
use ts_rs::TS;
use url::Url;

use crate::api::{self, DesktopIdentity};
use crate::clients::StreamSecurity;
use crate::desktop::EngineDesktop;
use crate::e2e::{Key, encode_key, random_secret};
use crate::envelope::ClientEnvelope;
use crate::hub::{ActiveConnection, Hub};
use crate::join::{Invitation, JOIN_TTL, JoinCheck, JoinCode, JoinKey, JoinState, KEY_GRACE};
use crate::pairing::{
    PairingAnswer, PairingCandidate, PairingHost, PairingOutcome, PairingRegistry, PairingRequest,
    StoredDevice, StoredRevocation, TrustedDevice,
};
use crate::relay::{Io, LinkStatus, Relay, RelayHost};
use crate::rpc::PermissionMode;
use crate::switch::{PairingMode, PairingStore};

pub const DOMAIN: DomainSpec = DomainSpec {
    name: "ftai_remote_control",
    version: 1,
    tables: &[REMOTE_SESSIONS],
};
/// 手机建的会话（只有这些能从手机删）。
const REMOTE_SESSIONS: &str = "remote_sessions";
/// 已配对的手机（按账号分开），与 0.12 同一个文件；只有公钥与名字，不是机密。
pub const DEVICES_DOMAIN: DomainSpec = DomainSpec {
    name: "ftai_remote_control_devices",
    version: 1,
    tables: &[],
};
/// 无人值守（Linux CLI）宿主持久化默认权限模式的存储域；桌面端由界面偏好驱动，不读写它。
pub const PERMISSION_DOMAIN: DomainSpec = DomainSpec {
    name: "ftai_remote_control_permission",
    version: 1,
    tables: &[],
};
/// 桌面端端到端加密长期私钥在凭据里的引用（与 0.12 的 `credentialRef('FTAI_REMOTE_CONTROL_E2E_KEY')` 同一条目）。
pub const IDENTITY_KEY_REF: &str = "FTAI_REMOTE_CONTROL_E2E_KEY";
/// 存储域的全局槽，与 0.12 共用。这几项都已不再读写：`enabled` 是旧的开关（插件在即开启），`accessUserId`、`accessAllowed`
/// 是旧的白名单结果（能不能用改由远程开关决定，项目规格文档）。留着是为了已存的数据照常通过 0.12 的校验。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Global {
    pub enabled: bool,
    pub access_user_id: String,
    pub access_allowed: bool,
}

/// 配对名单存储域的全局槽。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Devices {
    pub devices: Vec<StoredDevice>,
    /// 移除时不在线的设备（见 [`crate::pairing`]）；旧数据没有这一项。
    #[serde(default)]
    pub revoked: Vec<StoredRevocation>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteSession {
    created_at: u64,
}

pub(crate) fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

/// 服务与手机端操作共用的状态：存储、配对方式、默认权限模式，以及「有变化」的通知（界面的状态流据此推新快照）。
pub struct Shared {
    domain: Domain<Global>,
    pairing: PairingStore,
    permission_store: Option<Domain<Option<PermissionMode>>>,
    permission_mode: Mutex<Option<PermissionMode>>,
    changes: watch::Sender<u64>,
}

impl Shared {
    pub fn new(domain: Domain<Global>, pairing: PairingStore) -> Arc<Shared> {
        Arc::new(Shared {
            domain,
            pairing,
            permission_store: None,
            permission_mode: Mutex::new(None),
            changes: watch::Sender::new(0),
        })
    }

    /// 无人值守（命令行）宿主没有桌面渲染进程同步偏好：持久化默认权限模式，从未设置时默认「自动审查（guardian）」。
    pub fn new_unattended(
        domain: Domain<Global>,
        pairing: PairingStore,
        storages: &Path,
    ) -> anyhow::Result<Arc<Shared>> {
        let store = Domain::<Option<PermissionMode>>::open(storages, PERMISSION_DOMAIN, None)?;
        let initial = store.global()?.unwrap_or(PermissionMode::AutoReview);
        Ok(Arc::new(Shared {
            domain,
            pairing,
            permission_store: Some(store),
            permission_mode: Mutex::new(Some(initial)),
            changes: watch::Sender::new(0),
        }))
    }

    pub fn pairing(&self) -> PairingMode {
        self.pairing.get()
    }

    pub fn changed(&self) {
        self.changes.send_modify(|version| *version += 1);
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.changes.subscribe()
    }

    pub fn permission_mode(&self) -> Option<PermissionMode> {
        *self.permission_mode.lock()
    }

    /// 改默认权限模式并通知界面，返回是否变了。无人值守的宿主先落盘：写失败时不变，错误交回调用方，不能让用户以为已经收紧了权限、
    /// 重启后却回到原来的。
    pub fn set_permission_mode(&self, mode: PermissionMode) -> anyhow::Result<bool> {
        let mut current = self.permission_mode.lock();
        if *current == Some(mode) {
            return Ok(false);
        }
        if let Some(store) = &self.permission_store {
            store.set_global(&Some(mode))?;
        }
        *current = Some(mode);
        drop(current);
        self.changed();
        Ok(true)
    }

    pub fn is_remote(&self, session_id: &str) -> bool {
        self.domain
            .record::<RemoteSession>(REMOTE_SESSIONS, session_id)
            .unwrap_or_else(|error| {
                tracing::warn!("remote-control: reading remote session {session_id}: {error:#}");
                None
            })
            .is_some()
    }

    pub fn mark_remote(&self, session_id: &str) -> anyhow::Result<()> {
        self.domain.put(
            REMOTE_SESSIONS,
            session_id,
            &RemoteSession {
                created_at: now_millis(),
            },
        )
    }
}

/// 以登录身份出网用的 HTTP 客户端：有出网插件时按设置页的代理，否则用 `direct`；都不跟随跳转。
pub(crate) fn network_client(ctx: &Context, direct: &reqwest::Client) -> reqwest::Client {
    ctx.get(FTAI_NETWORK)
        .map_or_else(|| direct.clone(), |network| network.no_redirect_client())
}

/// 该走代理时到 `url` 的隧道；不用代理或没有出网插件时为 None（直连）。
pub(crate) async fn network_tunnel(
    ctx: &Context,
    url: &Url,
) -> anyhow::Result<Option<Box<dyn Io>>> {
    let Some(network) = ctx.get(FTAI_NETWORK) else {
        return Ok(None);
    };
    Ok(network
        .tunnel(url)
        .await?
        .map(|tunnel| Box::new(tunnel) as Box<dyn Io>))
}

/// 远程控制要的账号能力：登录态、启动时的恢复与模型清单刷新，以及用添加码接入新机器（[`crate::join`]）要的几项。
/// 由 ftai-account 提供，测试里换成替身。
pub trait Account: Send + Sync {
    /// 以当前登录身份直连 FTAI 服务端用的地址与请求头；未登录时为 None。
    fn connection(&self) -> Option<FtaiConnection>;
    /// 等启动时的登录恢复结束。
    fn restored(&self) -> BoxFuture<'_, ()>;
    /// 按桌面界面相同的节流规则刷新账号自带的模型清单。
    fn refresh_models(&self) -> BoxFuture<'_, ()>;
    /// 新机器一侧：发起挂在添加登记上的设备登录。
    fn start_device_sign_in(
        &self,
        enrollment: DeviceEnrollment,
    ) -> BoxFuture<'_, Result<DeviceSignInStart, RemoteError>>;
    /// 桌面端一侧：登记一次添加，返回多少秒后过期。
    fn enroll_device(&self, enrollment: String) -> BoxFuture<'_, Result<u64, RemoteError>>;
    /// 桌面端一侧：查登记的添加进行到哪一步。
    fn device_enrollment(
        &self,
        enrollment: String,
    ) -> BoxFuture<'_, Result<DeviceEnrollmentStatus, RemoteError>>;
    /// 兼容旧版客户端传入的提供方显示名 → 路由名映射。
    fn legacy_route_alias(&self, _legacy_name: &str) -> Option<&'static str> {
        None
    }
    /// 桌面端一侧：构造 `join/complete` 握手的附加参数。
    fn prepare_join_payload(&self, _share: bool) -> BoxFuture<'_, Map<String, Value>> {
        Box::pin(async { Map::new() })
    }
    /// 新机器一侧：处理 `join/complete` 收到的附加参数，返回要回给对端的 JSON 字段与本地交接结论。
    fn apply_join_payload(&self, _params: Value) -> BoxFuture<'_, (Map<String, Value>, JoinKey)> {
        Box::pin(async { (Map::new(), JoinKey::None) })
    }
    /// 桌面端一侧：解析被控端返回的 `join/complete` 附加结果。
    fn parse_join_result(&self, _result: &Value) -> JoinKey {
        JoinKey::None
    }
}

pub(crate) fn join_key_of(outcome: JoinCredentialOutcome) -> JoinKey {
    match outcome {
        JoinCredentialOutcome::None => JoinKey::None,
        JoinCredentialOutcome::Stored => JoinKey::Stored,
        JoinCredentialOutcome::Rejected => JoinKey::Rejected,
    }
}

impl Account for FtaiAccount {
    fn connection(&self) -> Option<FtaiConnection> {
        self.ftai_connection()
    }

    fn restored(&self) -> BoxFuture<'_, ()> {
        Box::pin(FtaiAccount::restored(self))
    }

    fn refresh_models(&self) -> BoxFuture<'_, ()> {
        Box::pin(self.load_models(false))
    }

    fn start_device_sign_in(
        &self,
        enrollment: DeviceEnrollment,
    ) -> BoxFuture<'_, Result<DeviceSignInStart, RemoteError>> {
        Box::pin(async move { FtaiAccount::start_device_sign_in(self, Some(&enrollment)).await })
    }

    fn enroll_device(&self, enrollment: String) -> BoxFuture<'_, Result<u64, RemoteError>> {
        Box::pin(async move { FtaiAccount::enroll_device(self, &enrollment).await })
    }

    fn device_enrollment(
        &self,
        enrollment: String,
    ) -> BoxFuture<'_, Result<DeviceEnrollmentStatus, RemoteError>> {
        Box::pin(async move { FtaiAccount::device_enrollment(self, &enrollment).await })
    }

    fn legacy_route_alias(&self, legacy_name: &str) -> Option<&'static str> {
        FtaiAccount::legacy_route_alias(self, legacy_name)
    }

    fn prepare_join_payload(&self, share: bool) -> BoxFuture<'_, Map<String, Value>> {
        Box::pin(FtaiAccount::prepare_join_payload(self, share))
    }

    fn apply_join_payload(&self, params: Value) -> BoxFuture<'_, (Map<String, Value>, JoinKey)> {
        Box::pin(async move {
            let (reply, outcome) = FtaiAccount::apply_join_payload(self, params).await;
            (reply, join_key_of(outcome))
        })
    }

    fn parse_join_result(&self, result: &Value) -> JoinKey {
        join_key_of(FtaiAccount::parse_join_result(self, result))
    }
}

/// 配对名单在宿主一侧：账号取自登录态，名单落在插件存储，变化推给界面。
struct DeviceBook {
    account: Weak<dyn Account>,
    domain: Domain<Devices>,
    shared: Arc<Shared>,
}

impl PairingHost for DeviceBook {
    fn user_id(&self) -> Option<String> {
        Some(self.account.upgrade()?.connection()?.user_id)
    }

    fn save(
        &self,
        devices: &[StoredDevice],
        revocations: &[StoredRevocation],
    ) -> anyhow::Result<()> {
        let saved = self.domain.set_global(&Devices {
            devices: devices.to_vec(),
            revoked: revocations.to_vec(),
        });
        if let Err(error) = &saved {
            tracing::warn!("remote-control: could not save paired devices: {error:#}");
        }
        saved
    }

    fn changed(&self) {
        self.shared.changed();
    }

    fn now(&self) -> u64 {
        now_millis()
    }
}

/// 名单文件里有没有设备（任何账号的）：以前的本机开关从没存过时据此判断升级前远程控制是否在用（[`crate::switch`]）。
pub(crate) fn has_stored_devices(storages: &Path) -> anyhow::Result<bool> {
    let domain = Domain::open(storages, DEVICES_DOMAIN, Devices::default())?;
    Ok(!domain.global()?.devices.is_empty())
}

/// 打开已配对手机的名单（`storages` 下的插件存储）。
pub fn pairing_registry(
    storages: &Path,
    account: Weak<dyn Account>,
    shared: Arc<Shared>,
) -> anyhow::Result<Arc<PairingRegistry>> {
    let domain = Domain::open(storages, DEVICES_DOMAIN, Devices::default())?;
    let stored = domain.global()?;
    Ok(PairingRegistry::new(
        Arc::new(DeviceBook {
            account,
            domain,
            shared,
        }),
        stored.devices,
        stored.revoked,
    ))
}

/// 手机端连接的端到端加密：桌面端的长期身份、配对名单与配对方式（虚拟客户端的 [`StreamSecurity`]）。
pub struct PhoneSecurity {
    ctx: Context,
    credentials: Arc<dyn CredentialProvider>,
    reference: CredentialRef,
    pairing: Arc<PairingRegistry>,
    shared: Arc<Shared>,
    account: Weak<dyn Account>,
    /// 备着的添加码（[`crate::join`]）。
    invitation: Arc<Invitation>,
    identity: Mutex<Identity>,
}

/// 桌面端长期私钥。
#[derive(Debug, Clone, Copy)]
enum Identity {
    Known(Key),
    /// 凭据里没有，第一次有手机握手时生成。
    Missing,
    /// 凭据的存放处现在用不了，不知道有没有：不握手，也不生成。
    Unreadable,
}

impl PhoneSecurity {
    /// 读出凭据里的桌面端身份。存放处整个用不了时先起着，等它恢复了再读（[`PhoneSecurity::reload`]）；只是这一条读不了时报错：
    /// 拿新身份覆盖读不出的旧身份，会让配对过的手机全部失效。
    pub async fn load(
        ctx: Context,
        credentials: Arc<dyn CredentialProvider>,
        pairing: Arc<PairingRegistry>,
        shared: Arc<Shared>,
        account: Weak<dyn Account>,
        invitation: Arc<Invitation>,
    ) -> anyhow::Result<PhoneSecurity> {
        let reference = CredentialRef::new(IDENTITY_KEY_REF)?;
        let identity = read_identity(&*credentials, &reference).await?;
        Ok(PhoneSecurity {
            ctx,
            credentials,
            reference,
            pairing,
            shared,
            account,
            invitation,
            identity: Mutex::new(identity),
        })
    }

    /// 凭据的存放处恢复之后重读。
    pub async fn reload(&self) {
        match read_identity(&*self.credentials, &self.reference).await {
            Ok(identity) => *self.identity.lock() = identity,
            Err(error) => {
                tracing::error!("remote-control: cannot read the end-to-end identity: {error:#}");
            }
        }
    }
}

/// 存的值不合法时记日志、当作没有（第一次有手机握手时换新的）。
async fn read_identity(
    credentials: &dyn CredentialProvider,
    reference: &CredentialRef,
) -> anyhow::Result<Identity> {
    let stored = match credentials.resolve(reference).await {
        Ok(stored) => stored,
        Err(error) if error.is::<StoreUnusable>() => return Ok(Identity::Unreadable),
        Err(error) => return Err(error),
    };
    let Some(stored) = stored else {
        return Ok(Identity::Missing);
    };
    let decoded = STANDARD
        .decode(&stored.value)
        .ok()
        .and_then(|bytes| Key::try_from(bytes).ok());
    Ok(match decoded {
        Some(key) => Identity::Known(key),
        None => {
            tracing::warn!(
                "remote-control: the stored end-to-end identity is invalid; a new one will be created"
            );
            Identity::Missing
        }
    })
}

impl StreamSecurity for PhoneSecurity {
    /// 没有时生成并在后台写进凭据。写入失败只记日志：本次照常可用，重启后会换成新身份，配对过的手机届时会提示身份变化、
    /// 要求重新配对。
    fn identity(&self) -> Option<Key> {
        let mut identity = self.identity.lock();
        match *identity {
            Identity::Known(key) => return Some(key),
            Identity::Unreadable => return None,
            Identity::Missing => {}
        }
        let created = random_secret().ok()?;
        *identity = Identity::Known(created);
        let credentials = self.credentials.clone();
        let reference = self.reference.clone();
        self.ctx.spawn(async move {
            if let Err(error) = credentials.set(&reference, &encode_key(&created)).await {
                tracing::warn!("remote-control: could not save the end-to-end identity: {error:#}");
            }
        });
        Some(created)
    }

    fn is_trusted(&self, public_key: &str) -> bool {
        self.pairing.is_trusted(public_key)
    }

    fn pairing_required(&self) -> bool {
        self.shared.pairing() == PairingMode::Required
    }

    /// 最近连接时间只是统计信息：在锁外写，写失败记录日志，但不把已经验证过的加密通道当成配对失败。
    fn seen(&self, public_key: &str) {
        let pairing = self.pairing.clone();
        let public_key = public_key.to_owned();
        self.ctx.spawn(async move {
            if let Err(error) = pairing.seen(&public_key) {
                tracing::warn!(
                    "remote-control: could not save the device last-seen time: {error:#}"
                );
            }
        });
    }

    /// 告知已移除之后，移除记录同样在锁外写回。
    fn take_revocation(&self, public_key: &str) -> bool {
        if !self.pairing.take_revocation(public_key) {
            return false;
        }
        let pairing = self.pairing.clone();
        self.ctx.spawn(async move { pairing.save_revocations() });
        true
    }

    /// 用添加码接进来的设备证明已经对上，不弹确认框，直接记进名单；写不进去时这次添加作废，连接按取消结束。
    fn request_pairing(
        &self,
        candidate: PairingCandidate,
        cancel: CancellationToken,
    ) -> BoxFuture<'static, PairingOutcome> {
        let Some(proof) = candidate.joined else {
            return Box::pin(self.pairing.request(candidate, cancel));
        };
        let pairing = self.pairing.clone();
        let invitation = self.invitation.clone();
        let shared = self.shared.clone();
        Box::pin(async move {
            match pairing.admit(&candidate) {
                Ok(()) => PairingOutcome::Joined(proof),
                Err(error) => {
                    tracing::warn!("remote-control: could not save the joined device: {error:#}");
                    invitation.abandon(&candidate.public_key);
                    shared.changed();
                    PairingOutcome::Cancelled
                }
            }
        })
    }

    fn join(&self, public_key: &str, binding: &Key, proof: &Key) -> JoinCheck {
        let check = self.invitation.check(public_key, binding, proof);
        match check {
            JoinCheck::NotJoining => return check,
            JoinCheck::Rejected => self.pairing.count_failed_join(),
            // 控制端迟迟不说要不要共享 Key 时按不共享收尾：到点通知界面重读状态
            JoinCheck::Accepted(_) => {
                let shared = self.shared.clone();
                self.ctx.spawn(async move {
                    tokio::time::sleep(KEY_GRACE).await;
                    shared.changed();
                });
            }
        }
        self.shared.changed();
        check
    }

    fn complete_join(
        &self,
        public_key: &str,
        params: Value,
    ) -> BoxFuture<'static, Option<Map<String, Value>>> {
        if !self.invitation.begin_completion(public_key) {
            return Box::pin(async { None });
        }
        let invitation = self.invitation.clone();
        let shared = self.shared.clone();
        let account = self.account.clone();
        let public_key = public_key.to_owned();
        Box::pin(async move {
            let (reply, outcome) = match account.upgrade() {
                Some(account) => account.apply_join_payload(params).await,
                None => (Map::new(), JoinKey::None),
            };
            invitation.complete(&public_key, outcome);
            shared.changed();
            Some(reply)
        })
    }

    fn unpair_device(&self, public_key: &str) -> BoxFuture<'static, anyhow::Result<()>> {
        let pairing = self.pairing.clone();
        let public_key = public_key.to_owned();
        Box::pin(async move {
            pairing.unpair_by_public_key(&public_key)?;
            Ok(())
        })
    }
}

/// 本机作为被控端展示给界面的身份与环境摘要。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemoteLocalDevice")]
pub struct LocalDeviceInfo {
    pub name: String,
    pub os: String,
    pub arch: String,
    pub app_version: String,
    pub local_ip: Option<String>,
    pub unattended: bool,
}

/// 界面看的状态（`ftaiRemoteControl.watch` 的推送）。
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteControlState {
    /// 「功能与插件」里这一行的开关「允许远程控制这台电脑」。
    pub enabled: bool,
    /// 连接到这台机器要不要配对确认：关着时也能改，开着时当场生效。
    pub pairing: PairingMode,
    pub connection: LinkStatus,
    /// 本机最近一次成功连上中继服务的毫秒时间戳；未连接时为 null。
    pub connected_at: Option<u64>,
    /// 本机的名称、系统、架构、版本与局域网 IP。
    pub local_device: LocalDeviceInfo,
    /// 服务端给这台桌面端的 id（二维码用）；还没登记上时为 null。
    pub server_id: Option<String>,
    /// 桌面端的默认权限模式：界面告诉这里的，或手机改的；界面还没告诉过时为 null。
    pub permission_mode: Option<PermissionMode>,
    /// 控制端打开着的会话：手机旧协议看着的，与控制端经宿主协议订阅着事件流的。界面不自动关掉其中的提问，会话行上标「打开着」。
    pub driven_session_ids: Vec<String>,
    /// 此刻正连在本机上的控制端连接列表（含已配对与临时连接）。
    pub active_connections: Vec<ActiveConnection>,
    /// 等待本机确认的配对请求，按到达顺序。
    pub pairing_requests: Vec<PairingRequest>,
    /// 当前账号已配对的手机。
    pub trusted_devices: Vec<TrustedDevice>,
    /// 用添加码接入（`ftaiRemoteControl.join`）的进展，给命令行看；没用过添加码时为 null。
    pub join: Option<JoinState>,
}

pub struct RemoteControl {
    ctx: Context,
    pub(crate) shared: Arc<Shared>,
    identity: DesktopIdentity,
    account: Weak<dyn Account>,
    pub(crate) hub: Arc<Hub<EngineDesktop>>,
    relay: Arc<Relay>,
    pairing: Arc<PairingRegistry>,
    invitation: Arc<Invitation>,
    /// 没有出网插件时登记用的客户端（不跟随跳转）。
    direct: reqwest::Client,
    connection: Mutex<LinkStatus>,
    /// 最近一次进入 `LinkStatus::Connected` 的毫秒时间戳。
    connected_at: Mutex<Option<u64>>,
    weak: Weak<RemoteControl>,
    /// 插件已撤销：不再连接。
    disposed: AtomicBool,
    /// 这一行的开关（跟随 `ftai_ext::switch`，见 [`RemoteControl::set_enabled`]）。
    enabled: AtomicBool,
    /// 宿主有客户端连着（`ftai_ext::presence`）；没提供分级时一直为真。无人值守时不看。
    attended: AtomicBool,
    /// 凭据存得下（`ftai_plugin_credentials_keyring::store`）。存不下时登录只在这次运行里有效，身份密钥也读不到，不让远程控制。
    credentials_saved: AtomicBool,
    /// 命令行安装的宿主：不要求有客户端连着（见模块说明）。
    unattended: bool,
    /// 无人值守时连着期间拿着的 `presence::hold`。
    hold: Mutex<Option<ftai_ext::presence::Hold>>,
}

impl RemoteControl {
    pub fn new(
        ctx: Context,
        shared: Arc<Shared>,
        identity: DesktopIdentity,
        account: Weak<dyn Account>,
        hub: Arc<Hub<EngineDesktop>>,
        relay: Arc<Relay>,
        pairing: Arc<PairingRegistry>,
        invitation: Arc<Invitation>,
        unattended: bool,
    ) -> anyhow::Result<Arc<RemoteControl>> {
        let direct = ftai_tls::http_client()
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let attended = ftai_ext::presence::current(&ctx).attended();
        let enabled = ftai_ext::switch::current(&ctx, crate::NAME);
        let service = Arc::new_cyclic(|weak| RemoteControl {
            ctx,
            shared,
            identity,
            account,
            hub,
            relay,
            pairing,
            invitation,
            direct,
            connection: Mutex::new(LinkStatus::Disabled),
            connected_at: Mutex::new(None),
            weak: weak.clone(),
            disposed: AtomicBool::new(false),
            enabled: AtomicBool::new(enabled),
            attended: AtomicBool::new(attended),
            credentials_saved: AtomicBool::new(true),
            unattended,
            hold: Mutex::new(None),
        });
        // 跟随这一行的开关：「功能与插件」页、命令行与 turnOn、turnOff 改的都是它。初值上面已经取了，第一次调用不会变
        let following = Arc::downgrade(&service);
        ftai_ext::switch::follow(&service.ctx, crate::NAME, move |on| {
            if let Some(service) = following.upgrade() {
                service.set_enabled(on);
            }
            async {}
        });
        Ok(service)
    }

    fn connection(&self) -> Option<FtaiConnection> {
        self.account.upgrade()?.connection()
    }

    fn user_id(&self) -> Option<String> {
        Some(self.connection()?.user_id)
    }

    pub async fn restored(&self) {
        if let Some(account) = self.account.upgrade() {
            account.restored().await;
        }
    }

    pub fn state(&self) -> RemoteControlState {
        let connection = *self.connection.lock();
        // 开着却因为凭据存不下而没连，要与「没开」分得出来
        let paused =
            self.enabled.load(Ordering::SeqCst) && !self.credentials_saved.load(Ordering::SeqCst);
        let connection = if paused {
            LinkStatus::Paused
        } else {
            connection
        };
        let connected_at = *self.connected_at.lock();
        RemoteControlState {
            enabled: self.enabled.load(Ordering::SeqCst),
            pairing: self.shared.pairing(),
            connection,
            connected_at,
            local_device: LocalDeviceInfo {
                name: self.identity.name.clone(),
                os: self.identity.os.clone(),
                arch: self.identity.arch.clone(),
                app_version: self.identity.app_version.clone(),
                local_ip: api::detect_local_ip(),
                unattended: self.unattended,
            },
            server_id: match connection {
                LinkStatus::Disabled | LinkStatus::Paused => None,
                _ => self.relay.server_id(),
            },
            permission_mode: self.shared.permission_mode(),
            driven_session_ids: self.hub.watched_session_ids(),
            active_connections: self
                .hub
                .active_connections(|public_key| self.pairing.is_trusted(public_key)),
            pairing_requests: self.pairing.pending_requests(),
            trusted_devices: self.pairing.trusted_devices(),
            join: self.invitation.state(),
        }
    }

    /// 主动断开一条活跃的控制端连接（不断开永久配对，对端下次仍可重连）。
    pub fn disconnect_connection(&self, connection_id: u64) -> bool {
        let closed = self.hub.disconnect_connection(connection_id);
        if closed {
            self.shared.changed();
        }
        closed
    }

    /// 新机器上的 `ftai setup` 拿着桌面端给的添加码接入（[`crate::join`]）：发起挂在那次添加上的设备登录，并备好自动
    /// 配对。已登录时也照样发起，确认后换成桌面端的账号。添加码读不懂、账号服务不认它时是 `join-code-invalid`，什么都不备。
    pub async fn join(&self, code: &str) -> Result<DeviceSignInStart, RemoteError> {
        let invalid = || {
            RemoteError::new(
                "ftai-remote-control/join-code-invalid",
                "the join code is invalid, expired or already used",
            )
            .with_details(json!({}))
        };
        let code = JoinCode::parse(code).ok_or_else(invalid)?;
        let account = self
            .account
            .upgrade()
            .ok_or_else(|| RemoteError::internal("the account service is gone"))?;
        let start = account
            .start_device_sign_in(DeviceEnrollment {
                id: code.enrollment(),
                device_id: self.identity.installation_id.clone(),
            })
            .await
            .map_err(|error| match error.code.as_str() {
                "ftai-account/device-enrollment-invalid" => invalid(),
                _ => error,
            })?;
        self.invitation.arm(code.pairing_key());
        self.shared.changed();
        // 没等到桌面端连上来：到点通知界面重读状态（过期在读到时算出）
        let shared = self.shared.clone();
        self.ctx.spawn(async move {
            tokio::time::sleep(JOIN_TTL).await;
            shared.changed();
        });
        Ok(start)
    }

    /// 开启远程控制（命令行的 `ftai remote-control on`）：先存下配对方式，再打开这一行的开关。顺序不能反：开关先开、配对方式
    /// 没存上时，会按旧的方式（可能是不要配对）放设备连进来。开关没打开（宿主没提供）时配对方式已经存下，远程控制照旧关着。
    pub fn turn_on(&self, pairing: PairingMode) -> anyhow::Result<()> {
        self.set_pairing(pairing)?;
        ftai_ext::switch::set(&self.ctx, crate::NAME, true)?;
        self.sync_switch();
        Ok(())
    }

    /// 关上这一行的开关：断开全部设备，配对方式留着；备着的添加码作废。
    pub fn turn_off(&self) -> anyhow::Result<()> {
        ftai_ext::switch::set(&self.ctx, crate::NAME, false)?;
        self.invitation.clear();
        self.sync_switch();
        Ok(())
    }

    /// 改配对方式：开着时当场生效，关着时只是记下，开启时用它。写失败时什么都不变，错误交回界面。
    pub fn set_pairing(&self, pairing: PairingMode) -> anyhow::Result<()> {
        let previous = self.shared.pairing.set(pairing)?;
        // 改成要配对：不要配对期间连上的设备不在名单里，断开它们，重新握手时走配对
        if pairing == PairingMode::Required && previous != PairingMode::Required {
            self.hub
                .close_unpaired(|public_key| self.pairing.is_trusted(public_key));
        }
        self.shared.changed();
        Ok(())
    }

    /// 改了开关之后马上按它此刻的值连接或断开，turnOn、turnOff 返回时状态已经跟上；跟随者随后收到同一个值，不再变。取此刻的值
    /// 而不是刚设的：别处恰好同时拨了开关时，两边最后都落在开关的最新值上。
    fn sync_switch(&self) {
        self.set_enabled(ftai_ext::switch::current(&self.ctx, crate::NAME));
    }

    /// 这一行的开关变了：开着、已登录（桌面端另要有客户端连着）就连，关上时断开全部设备。没变时什么都不做。
    fn set_enabled(&self, on: bool) {
        if self.enabled.swap(on, Ordering::SeqCst) == on {
            return;
        }
        self.reconcile();
        self.shared.changed();
    }

    /// 界面告诉这里桌面端的默认权限模式（启动时与用户在输入框切换时），同时告诉各台手机。
    pub fn set_permission_mode(&self, mode: PermissionMode) -> anyhow::Result<()> {
        if self.shared.set_permission_mode(mode)? {
            self.hub.broadcast(
                "remoteControl/permissionMode/changed",
                json!({ "permissionMode": mode }),
            );
        }
        Ok(())
    }

    /// 启动时等登录恢复完再按条件连接：恢复之前还没有登录态。
    pub async fn connect_when_restored(self: Arc<Self>) {
        self.restored().await;
        self.reconcile();
    }

    /// 宿主有没有客户端连着：都走了就断开（手机显示离线），有人连上后按条件重连。无人值守时不跟随分级。
    pub fn set_attended(&self, attended: bool) {
        self.attended.store(attended, Ordering::SeqCst);
        self.reconcile();
    }

    /// 凭据存不存得下：存不下时断开，恢复了按条件重连。
    pub fn set_credentials_saved(&self, saved: bool) {
        self.credentials_saved.store(saved, Ordering::SeqCst);
        self.reconcile();
    }

    /// 换人或退出：断开所有手机端（不能让前一位用户的手机继续控制），再按新账号重新登记、连接。
    pub fn user_changed(&self) {
        self.disconnect_all();
        self.reconcile();
    }

    /// 本机用户输入手机上的验证码（或 None 拒绝）答复一台手机。请求已结束（过期、另一窗口已答、手机已断开）时回
    /// [`PairingAnswer::Gone`]，状态流随后会把它从待确认里去掉。批准等名单落盘，写失败把错误交回界面；
    /// 同一设备换了密钥时，落盘后断开旧密钥的连接。
    pub fn respond_pairing(
        &self,
        request_id: &str,
        code: Option<&str>,
    ) -> anyhow::Result<PairingAnswer> {
        self.pairing.respond(request_id, code, |public_key| {
            self.hub.disconnect_device(public_key)
        })
    }

    /// 移除一台已配对的手机并立即断开它；只有名单落盘成功才断流，写失败把错误交回界面。
    pub fn revoke_device(&self, device_id: &str) -> anyhow::Result<()> {
        let user_id = self.user_id();
        // 连着的手机马上会收到 deviceRevoked；不在线的留一条记录，等它下次连上来再告诉它
        let revoked = self
            .pairing
            .revoke(device_id, |public_key| !self.hub.has_device(public_key))?;
        // 写入期间换了账号时，旧账号的连接早已关闭；不能再按同一公钥误断新账号的连接
        if let Some(public_key) = revoked
            && self.user_id() == user_id
        {
            self.hub.disconnect_device(&public_key);
        }
        Ok(())
    }

    /// 二维码：小程序码图片的 data URL（永久有效）。
    pub async fn entry_code(&self) -> Result<String, RemoteError> {
        let connection = self.connection().ok_or_else(|| {
            RemoteError::new("ftai-remote-control/signed-out", "not signed in")
                .with_details(json!({}))
        })?;
        let server_id = self.relay.server_id().ok_or_else(|| {
            RemoteError::new(
                "ftai-remote-control/not-enrolled",
                "this desktop is not enrolled yet",
            )
            .with_details(json!({}))
        })?;
        api::entry_code(&self.http(), &connection, &server_id)
            .await
            .map_err(|error| {
                RemoteError::new("ftai-remote-control/request-failed", error.message.clone())
                    .with_details(json!({ "message": error.message }))
            })
    }

    /// 插件撤销。
    pub fn dispose(&self) {
        self.disposed.store(true, Ordering::SeqCst);
        self.hold.lock().take();
        self.disconnect_all();
        self.pairing.cancel_all();
    }

    /// 断开长连接与全部手机端。换人或退出时也这样（不能让前一位用户的手机继续控制），之后按新账号重新登记。
    pub fn disconnect_all(&self) {
        if self.relay.stop() {
            *self.connection.lock() = LinkStatus::Disabled;
            *self.connected_at.lock() = None;
        }
        self.hub.close_all();
        self.shared.changed();
    }

    /// 按这一行的开关、登录态与宿主有没有客户端连接或断开（见模块说明）。能不能用由远程开关决定：不能用时宿主停掉整个插件，
    /// 这里不再判断。
    fn reconcile(&self) {
        if self.disposed.load(Ordering::SeqCst) {
            return;
        }
        let ready = self.enabled.load(Ordering::SeqCst)
            && (self.unattended || self.attended.load(Ordering::SeqCst))
            && self.credentials_saved.load(Ordering::SeqCst)
            && self.connection().is_some();
        if self.unattended {
            let mut hold = self.hold.lock();
            if !ready {
                hold.take();
            } else if hold.is_none() {
                *hold = ftai_ext::presence::hold(&self.ctx);
            }
        }
        if ready {
            let host: Weak<dyn RelayHost> = self.weak.clone();
            self.relay.start(host);
            self.shared.changed();
        } else {
            self.disconnect_all();
        }
    }

    fn http(&self) -> reqwest::Client {
        network_client(&self.ctx, &self.direct)
    }

    /// 被控端导入远程附件时所需的 HTTP 客户端、登录连接与本机 `server_id`。
    pub(crate) fn attachment_context(
        &self,
    ) -> Result<(reqwest::Client, FtaiConnection, String), RemoteError> {
        let connection = self.connection().ok_or_else(|| {
            RemoteError::new("ftai-remote-control/signed-out", "not signed in")
                .with_details(json!({}))
        })?;
        let server_id = self.relay.server_id().ok_or_else(|| {
            RemoteError::new(
                "ftai-remote-control/not-enrolled",
                "this desktop is not enrolled yet",
            )
            .with_details(json!({}))
        })?;
        Ok((self.http(), connection, server_id))
    }
}

impl RelayHost for RemoteControl {
    fn identity(&self) -> &DesktopIdentity {
        &self.identity
    }

    fn connection(&self) -> Option<FtaiConnection> {
        RemoteControl::connection(self)
    }

    fn http(&self) -> reqwest::Client {
        RemoteControl::http(self)
    }

    fn tunnel<'a>(&'a self, url: &'a Url) -> BoxFuture<'a, anyhow::Result<Option<Box<dyn Io>>>> {
        Box::pin(network_tunnel(&self.ctx, url))
    }

    fn cursor(&self) -> Option<String> {
        self.hub.cursor()
    }

    fn opened(&self) {
        self.hub.resend();
    }

    fn envelope(&self, envelope: ClientEnvelope) {
        self.hub.envelope(envelope);
    }

    fn status(&self, status: LinkStatus) {
        let previous = std::mem::replace(&mut *self.connection.lock(), status);
        let mut connected_at = self.connected_at.lock();
        if status == LinkStatus::Connected {
            if previous != LinkStatus::Connected || connected_at.is_none() {
                *connected_at = Some(now_millis());
            }
        } else {
            *connected_at = None;
        }
        drop(connected_at);
        self.shared.changed();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unattended_shared_defaults_and_persists_permission_mode() {
        let dir = tempfile::tempdir().unwrap();
        let storages = dir.path();
        let shared = Shared::new_unattended(
            Domain::open(storages, DOMAIN, Global::default()).unwrap(),
            PairingStore::open(storages).unwrap(),
            storages,
        )
        .unwrap();
        assert_eq!(shared.permission_mode(), Some(PermissionMode::AutoReview));
        assert!(shared.set_permission_mode(PermissionMode::Full).unwrap());
        assert!(!shared.set_permission_mode(PermissionMode::Full).unwrap());
        assert_eq!(shared.permission_mode(), Some(PermissionMode::Full));

        let reopened = Shared::new_unattended(
            Domain::open(storages, DOMAIN, Global::default()).unwrap(),
            PairingStore::open(storages).unwrap(),
            storages,
        )
        .unwrap();
        assert_eq!(reopened.permission_mode(), Some(PermissionMode::Full));
    }
}
