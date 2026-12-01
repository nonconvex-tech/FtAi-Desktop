//! 设备配对，照 0.12 的 pairing.ts：已配对设备的名单与等待本机确认的配对请求。
//!
//! 未配对的手机完成加密握手后不能收发任何业务消息，要等本机用户在确认框里输入手机上显示的 6 位验证码；
//! 输对才允许并记下它的长期公钥，之后免确认；输错这次连接即结束。仅凭账号登录态因此控制不了这台电脑。
//!
//! - 名单只有公钥、名字与时间，不是机密，存在插件存储里；桌面端自己的长期私钥在凭据里（见 [`crate::service`]）。
//! - 名单按账号分开：配对是在某个账号登录时由本机用户允许的，换了账号的人不该继承前一位用户允许过的手机。
//! - 同时等待确认的请求最多 3 个、每个 120 秒过期：持有账号 token 的人反复发起握手也只能刷出有限的确认框。
//! - 请求只经界面的 `watch` 状态流给本机看，手机端的 JSON-RPC 拿不到也答不了。
//! - 验证码只留在宿主里比对、不推给界面：界面上看不到它，用户只能照手机上的输入，「核对」不会退化成直接点允许。
//!   输错一次这次连接就结束，不能在同一个确认框里重试：中转若在冒充手机，它看得到确认框何时关闭，重试等于给它试错的机会。
//!   手机可以重新发起配对，新握手换了临时密钥、验证码也随之更换，每个码仍只有一次机会。
//! - 输错与冒充在本机分不出来，所以按账号限频：10 分钟内输错 3 次，之后的配对请求直接回冷却、不弹确认框，
//!   直到最早那次输错过了 10 分钟；输对一次清零。冷却开始时还没答复的请求一并结束，免得排队的请求继续试码。
//!   输错记录只在内存里：重启宿主要本机用户动手，不必防。
//! - 信任与撤销都先等名单落盘，再更新内存、通知界面或断开旧流；写失败时不能制造只在本次进程里生效的假成功。
//! - 名单的修改串行执行：落盘是同步的，整个读—改—写在一把锁里，后一次一定基于前一次的最终名单。这把锁里会回调调用方
//!   （断开旧流），所以不能在集线器的锁里取它（[`PairingRegistry::seen`] 由调用方放到锁外）。
//! - 移除时手机不在线、收不到 deviceRevoked 的，留一条一次性的移除记录（与名单同一个文件）：它下次连上来先被告知「已移除」
//!   （手机据此隐藏这台电脑、不再自动连），而不是在本机再弹一次配对请求；记录随即删除，用户再扫码连接时照常配对。

use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use ts_rs::TS;

use crate::e2e::Key;

/// 同时等待本机确认的配对请求上限。
pub const MAX_PENDING_PAIRINGS: usize = 3;
/// 配对请求的有效期。
pub const PAIRING_TTL: Duration = Duration::from_secs(120);
/// 最近连接时间只在相差一分钟以上时才写回，免得每次重连都写存储（毫秒）。
const LAST_SEEN_RESOLUTION_MS: u64 = 60_000;
/// 每个账号最多保留的移除记录，旧的先丢：丢了只是那台手机下次连上来时多弹一次配对请求。
pub const MAX_REVOCATIONS_PER_USER: usize = 20;
/// 统计输错验证码的时间窗口（毫秒）与次数上限（见模块说明）。
pub const MISMATCH_WINDOW_MS: u64 = 10 * 60_000;
pub const MAX_MISMATCHES: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairingOutcome {
    Approved,
    Rejected,
    /// 本机输入的验证码不一致。
    Mismatch,
    Expired,
    Busy,
    /// 短时间内输错太多次，暂不接受新的配对请求。
    Cooldown,
    Cancelled,
    /// 用添加码接进来的（[`crate::join`]），已记进名单；带着本机要回给它的证明。
    Joined(Key),
}

/// 本机对配对请求的答复结果（`ftaiRemoteControl.respondPairing` 的返回）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemotePairingAnswer")]
pub enum PairingAnswer {
    /// 已允许，名单已落盘。
    Approved,
    Rejected,
    /// 验证码输错，这次连接已结束。
    Mismatch,
    /// 验证码输错且短时间内错得太多，新的配对请求暂停一段时间。
    Locked,
    /// 请求已结束（过期、另一窗口已答、手机已断开）。
    Gone,
}

/// 握手完成、等待确认的设备。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairingCandidate {
    pub device_id: String,
    pub device_name: String,
    /// 设备长期公钥（base64）。
    pub public_key: String,
    pub verification_code: String,
    /// 握手时出示了对得上的添加码证明（[`crate::join`]）：不用人工确认，值是本机要回给它的证明。
    pub joined: Option<Key>,
}

/// 存下来的已配对设备。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredDevice {
    /// 允许它时桌面端登录的账号。
    pub user_id: String,
    pub device_id: String,
    pub device_name: String,
    pub public_key: String,
    pub paired_at: u64,
    pub last_seen_at: u64,
}

/// 移除时不在线的设备，等它下次连上来告诉它（见模块说明）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredRevocation {
    pub user_id: String,
    pub public_key: String,
    pub revoked_at: u64,
}

/// 一台未配对的手机完成握手后等本机用户确认的请求（界面 `watch` 状态的 `pairingRequests`）。
/// 不带验证码：用户照手机上显示的输入，由宿主比对（见模块说明）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemotePairingRequest")]
pub struct PairingRequest {
    pub request_id: String,
    pub device_id: String,
    pub device_name: String,
    /// 过期时间（毫秒时间戳），过期按拒绝处理。
    pub expires_at: u64,
}

/// 已与这台电脑配对、之后免确认的手机（界面 `watch` 状态的 `trustedDevices`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemoteTrustedDevice")]
pub struct TrustedDevice {
    pub device_id: String,
    pub device_name: String,
    /// 配对时间（毫秒时间戳）。
    pub paired_at: u64,
    /// 最近一次连接时间（毫秒时间戳，精度一分钟）。
    pub last_seen_at: u64,
}

/// 名单在宿主一侧的依赖。
pub trait PairingHost: Send + Sync {
    /// 当前登录的账号；未登录为 None（此时谁都不受信任）。
    fn user_id(&self) -> Option<String>;
    /// 名单或移除记录变了：两者一起写回存储。只有写成功的名单才会成为当前内存状态；移除记录只是提示，写失败照样生效。
    fn save(
        &self,
        devices: &[StoredDevice],
        revocations: &[StoredRevocation],
    ) -> anyhow::Result<()>;
    /// 待确认请求或名单变了：推给界面。
    fn changed(&self);
    /// 毫秒时间戳。
    fn now(&self) -> u64;
}

struct Pending {
    view: PairingRequest,
    candidate: PairingCandidate,
    /// 发起请求时的账号：批准记到它名下。
    user_id: String,
    /// 发起方（手机的流）已关掉。取消了的请求等它自己的等待摘掉，在此之前不算数、也答不了。
    cancel: CancellationToken,
    settle: oneshot::Sender<PairingOutcome>,
}

impl Pending {
    fn live(&self) -> bool {
        !self.cancel.is_cancelled()
    }
}

struct State {
    devices: Vec<StoredDevice>,
    revocations: Vec<StoredRevocation>,
    /// 按到达顺序。
    pending: Vec<Pending>,
    /// 各账号最近输错验证码的时间（毫秒时间戳）。
    mismatches: Vec<(String, u64)>,
}

pub struct PairingRegistry {
    host: Arc<dyn PairingHost>,
    state: Mutex<State>,
    /// 串行化名单写入（见模块说明）。
    mutation: Mutex<()>,
}

/// 一次登记了的请求的等待：被丢掉（没等到结论）时把请求摘掉，界面的确认框随之消失。
struct Waiting {
    registry: Arc<PairingRegistry>,
    request_id: String,
    decided: oneshot::Receiver<PairingOutcome>,
    deadline: Instant,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        self.registry
            .settle(&self.request_id, PairingOutcome::Cancelled);
    }
}

impl PairingRegistry {
    /// `devices` 与 `revocations` 是存储里的名单与移除记录（插件启动时读出），含所有账号的。
    pub fn new(
        host: Arc<dyn PairingHost>,
        devices: Vec<StoredDevice>,
        revocations: Vec<StoredRevocation>,
    ) -> Arc<PairingRegistry> {
        Arc::new(PairingRegistry {
            host,
            state: Mutex::new(State {
                devices,
                revocations,
                pending: Vec::new(),
                mismatches: Vec::new(),
            }),
            mutation: Mutex::new(()),
        })
    }

    pub fn is_trusted(&self, public_key: &str) -> bool {
        let Some(user_id) = self.host.user_id() else {
            return false;
        };
        self.state
            .lock()
            .unwrap()
            .devices
            .iter()
            .any(|device| device.user_id == user_id && device.public_key == public_key)
    }

    /// 已配对设备连上来了：更新最近连接时间。这只是统计信息，调用方可以记录写失败后继续连接。
    pub fn seen(&self, public_key: &str) -> anyhow::Result<()> {
        let Some(user_id) = self.host.user_id() else {
            return Ok(());
        };
        let _serial = self.mutation.lock().unwrap();
        let now = self.host.now();
        let mut next = self.devices();
        let Some(device) = next
            .iter_mut()
            .find(|device| device.user_id == user_id && device.public_key == public_key)
        else {
            return Ok(());
        };
        if now.saturating_sub(device.last_seen_at) < LAST_SEEN_RESOLUTION_MS {
            return Ok(());
        }
        device.last_seen_at = now;
        self.persist(next)
    }

    /// 请本机确认一台设备。请求在调用时就登记（界面随即看到）；返回的 future 在本机答复、过期、`cancel` 取消（手机断开）
    /// 或请求数已满时得出结论。`Approved` 只在设备名单成功落盘后给出，写失败按取消处理、异常交给答复方。
    pub fn request(
        self: &Arc<Self>,
        candidate: PairingCandidate,
        cancel: CancellationToken,
    ) -> impl Future<Output = PairingOutcome> + Send + use<> {
        let registered = self.register(candidate, &cancel);
        async move {
            let mut waiting = match registered {
                Ok(waiting) => waiting,
                Err(outcome) => return outcome,
            };
            let lapsed = tokio::select! {
                decided = &mut waiting.decided => return decided.unwrap_or(PairingOutcome::Cancelled),
                () = tokio::time::sleep_until(waiting.deadline) => PairingOutcome::Expired,
                () = cancel.cancelled() => PairingOutcome::Cancelled,
            };
            waiting.registry.settle(&waiting.request_id, lapsed);
            // 本机正在批准（请求已拿走、等名单落盘）时过期或断开不算数，等批准的结论
            (&mut waiting.decided)
                .await
                .unwrap_or(PairingOutcome::Cancelled)
        }
    }

    fn register(
        self: &Arc<Self>,
        candidate: PairingCandidate,
        cancel: &CancellationToken,
    ) -> Result<Waiting, PairingOutcome> {
        // 批准归属发起请求时的账号：即使写入期间换了账号，也不能把设备记到新账号名下
        let user_id = self.host.user_id();
        let expires_at = self.host.now() + PAIRING_TTL.as_millis() as u64;
        let request_id = uuid::Uuid::new_v4().to_string();
        let (settle, decided) = oneshot::channel();
        let now = self.host.now();
        {
            let mut state = self.state.lock().unwrap();
            if cancel.is_cancelled() {
                return Err(PairingOutcome::Cancelled);
            }
            if let Some(user_id) = &user_id
                && cooling_down(&mut state, user_id, now)
            {
                return Err(PairingOutcome::Cooldown);
            }
            if state
                .pending
                .iter()
                .filter(|pending| pending.live())
                .count()
                >= MAX_PENDING_PAIRINGS
            {
                return Err(PairingOutcome::Busy);
            }
            let Some(user_id) = user_id else {
                return Err(PairingOutcome::Cancelled);
            };
            state.pending.push(Pending {
                view: PairingRequest {
                    request_id: request_id.clone(),
                    device_id: candidate.device_id.clone(),
                    device_name: candidate.device_name.clone(),
                    expires_at,
                },
                candidate,
                user_id,
                cancel: cancel.clone(),
                settle,
            });
        }
        self.host.changed();
        Ok(Waiting {
            registry: self.clone(),
            request_id,
            decided,
            deadline: Instant::now() + PAIRING_TTL,
        })
    }

    /// 本机用户的答复：输入的验证码，或 None 表示拒绝。验证码不一致结束这次连接并计入限频（见模块说明），
    /// 这次输错触发冷却时返回 [`PairingAnswer::Locked`]，并结束其余还在等的请求。
    /// 批准会等名单落盘；同一设备换了密钥时，落盘后把不再受信任的旧公钥交给 `replaced`（调用方断开它们）。
    /// 写失败时请求按取消结束，错误交回答复方。
    pub fn respond(
        &self,
        request_id: &str,
        code: Option<&str>,
        replaced: impl Fn(&str),
    ) -> anyhow::Result<PairingAnswer> {
        let pending = {
            let mut state = self.state.lock().unwrap();
            // 手机已断开、还没来得及摘掉的请求按不在处理，不能再被批准
            let Some(index) = state
                .pending
                .iter()
                .position(|pending| pending.view.request_id == request_id && pending.live())
            else {
                return Ok(PairingAnswer::Gone);
            };
            state.pending.remove(index)
        };
        // 先从待确认里拿走，防止两个窗口重复批准；流仍等落盘结果，不会提前就绪
        self.host.changed();
        let Some(code) = code else {
            let _ = pending.settle.send(PairingOutcome::Rejected);
            return Ok(PairingAnswer::Rejected);
        };
        if !same_code(code, &pending.candidate.verification_code) {
            let _ = pending.settle.send(PairingOutcome::Mismatch);
            return Ok(self.count_mismatch(&pending.user_id));
        }
        match self.trust(&pending.candidate, &pending.user_id, replaced) {
            Ok(()) => {
                let _ = pending.settle.send(PairingOutcome::Approved);
                let user_id = &pending.user_id;
                self.state
                    .lock()
                    .unwrap()
                    .mismatches
                    .retain(|(item, _)| item != user_id);
                Ok(PairingAnswer::Approved)
            }
            Err(error) => {
                let _ = pending.settle.send(PairingOutcome::Cancelled);
                Err(error)
            }
        }
    }

    /// 用添加码接进来的设备（握手时证明已经对上）：不经人工确认，直接记进当前账号的名单。它不清输错记录：那是人工输码的
    /// 限频，与这条路径无关。同一设备换了密钥时旧公钥随之不再受信任，调用方按名单断开它们。
    pub fn admit(&self, candidate: &PairingCandidate) -> anyhow::Result<()> {
        let user_id = self
            .host
            .user_id()
            .ok_or_else(|| anyhow::anyhow!("not signed in"))?;
        self.trust(candidate, &user_id, |_| {})
    }

    /// 握手出示的添加码证明不对：同输错验证码一样计入限频。
    pub fn count_failed_join(&self) {
        if let Some(user_id) = self.host.user_id() {
            self.count_mismatch(&user_id);
        }
    }

    /// 移除当前账号的一台已配对设备。落盘成功后返回它的公钥（调用方据此断开当前连接）；不认识的设备为 None，
    /// 写失败时报错且保留名单。`remember` 在名单落盘后按公钥问一次要不要留移除记录（它此刻不在线、收不到 deviceRevoked 时）；
    /// 它在名单的锁里调用，可以取集线器的锁。
    pub fn revoke(
        &self,
        device_id: &str,
        remember: impl Fn(&str) -> bool,
    ) -> anyhow::Result<Option<String>> {
        let user_id = self.host.user_id();
        let _serial = self.mutation.lock().unwrap();
        let mut next = self.devices();
        let Some(index) = next.iter().position(|device| {
            Some(&device.user_id) == user_id.as_ref() && device.device_id == device_id
        }) else {
            return Ok(None);
        };
        let removed = next.remove(index);
        self.persist(next)?;
        if remember(&removed.public_key) {
            let mut state = self.state.lock().unwrap();
            let same = |item: &StoredRevocation| item.user_id == removed.user_id;
            state
                .revocations
                .retain(|item| !(same(item) && item.public_key == removed.public_key));
            state.revocations.push(StoredRevocation {
                user_id: removed.user_id.clone(),
                public_key: removed.public_key.clone(),
                revoked_at: self.host.now(),
            });
            // 按移除先后排着：超出上限时丢这个账号最早的几条
            let mut excess = state
                .revocations
                .iter()
                .filter(|item| same(item))
                .count()
                .saturating_sub(MAX_REVOCATIONS_PER_USER);
            state.revocations.retain(|item| {
                let oldest = excess > 0 && same(item);
                excess -= usize::from(oldest);
                !oldest
            });
            drop(state);
            self.write_revocations();
        }
        Ok(Some(removed.public_key))
    }

    /// 控制端主动在自己那一侧删除了这台机器（`remoteControl/device/unpair`）：按它已验证的长期公钥移出当前账号的已配对名单，
    /// 同时清掉同公钥的历史离线移除记录（它是自己主动解绑的，之后再扫码应直接走正常配对）。
    pub fn unpair_by_public_key(&self, public_key: &str) -> anyhow::Result<bool> {
        let Some(user_id) = self.host.user_id() else {
            return Ok(false);
        };
        let _serial = self.mutation.lock().unwrap();
        let mut next = self.devices();
        let before = next.len();
        next.retain(|device| !(device.user_id == user_id && device.public_key == public_key));
        let removed = next.len() < before;
        let cleared_revocation = {
            let mut state = self.state.lock().unwrap();
            let rev_before = state.revocations.len();
            state
                .revocations
                .retain(|item| !(item.user_id == user_id && item.public_key == public_key));
            state.revocations.len() < rev_before
        };
        if removed {
            self.persist(next)?;
        } else if cleared_revocation {
            self.write_revocations();
        }
        Ok(removed)
    }

    /// 这台设备在当前账号下有没有移除记录；有则从内存删掉（一次性）并返回 true，调用方告诉它已被移除。
    /// 在虚拟客户端的锁里调用，所以不等落盘：调用方随后在锁外经 [`PairingRegistry::save_revocations`] 写回。
    pub fn take_revocation(&self, public_key: &str) -> bool {
        let Some(user_id) = self.host.user_id() else {
            return false;
        };
        let mut state = self.state.lock().unwrap();
        let before = state.revocations.len();
        state
            .revocations
            .retain(|item| item.user_id != user_id || item.public_key != public_key);
        state.revocations.len() < before
    }

    /// 把移除记录写回存储，排在名单的其他修改之后。
    pub fn save_revocations(&self) {
        let _serial = self.mutation.lock().unwrap();
        self.write_revocations();
    }

    /// 撤销全部仍在等待答复的请求（插件撤销）；已开始落盘的批准仍只写回原账号。
    pub fn cancel_all(&self) {
        let pending = std::mem::take(&mut self.state.lock().unwrap().pending);
        if pending.is_empty() {
            return;
        }
        for pending in pending {
            let _ = pending.settle.send(PairingOutcome::Cancelled);
        }
        self.host.changed();
    }

    /// 等待本机确认的请求，按到达顺序。
    pub fn pending_requests(&self) -> Vec<PairingRequest> {
        self.state
            .lock()
            .unwrap()
            .pending
            .iter()
            .filter(|pending| pending.live())
            .map(|pending| pending.view.clone())
            .collect()
    }

    /// 当前账号的已配对设备。
    pub fn trusted_devices(&self) -> Vec<TrustedDevice> {
        let user_id = self.host.user_id();
        self.state
            .lock()
            .unwrap()
            .devices
            .iter()
            .filter(|device| Some(&device.user_id) == user_id.as_ref())
            .map(|device| TrustedDevice {
                device_id: device.device_id.clone(),
                device_name: device.device_name.clone(),
                paired_at: device.paired_at,
                last_seen_at: device.last_seen_at,
            })
            .collect()
    }

    /// 记一次输错；到了上限就进入冷却，并结束这个账号其余还在等的请求。
    fn count_mismatch(&self, user_id: &str) -> PairingAnswer {
        let now = self.host.now();
        let ended = {
            let mut state = self.state.lock().unwrap();
            state.mismatches.push((user_id.to_owned(), now));
            if !cooling_down(&mut state, user_id, now) {
                return PairingAnswer::Mismatch;
            }
            let (ended, kept) = std::mem::take(&mut state.pending)
                .into_iter()
                .partition(|pending| pending.user_id == user_id);
            state.pending = kept;
            ended
        };
        let ended: Vec<Pending> = ended;
        if !ended.is_empty() {
            for pending in ended {
                let _ = pending.settle.send(PairingOutcome::Cooldown);
            }
            self.host.changed();
        }
        PairingAnswer::Locked
    }

    fn devices(&self) -> Vec<StoredDevice> {
        self.state.lock().unwrap().devices.clone()
    }

    /// 请求还在时摘掉并给出结论；已被别处摘掉（答复、过期、取消）时什么也不做。
    fn settle(&self, request_id: &str, outcome: PairingOutcome) {
        let pending = {
            let mut state = self.state.lock().unwrap();
            let Some(index) = state
                .pending
                .iter()
                .position(|pending| pending.view.request_id == request_id)
            else {
                return;
            };
            state.pending.remove(index)
        };
        let _ = pending.settle.send(outcome);
        self.host.changed();
    }

    /// 记到发起配对的账号名下；同一设备标识重新配对（手机清了存储、换了密钥）时替换旧记录。
    fn trust(
        &self,
        candidate: &PairingCandidate,
        user_id: &str,
        replaced: impl Fn(&str),
    ) -> anyhow::Result<()> {
        let _serial = self.mutation.lock().unwrap();
        let now = self.host.now();
        let devices = self.devices();
        let same_device = |device: &StoredDevice| {
            device.user_id == user_id
                && (device.device_id == candidate.device_id
                    || device.public_key == candidate.public_key)
        };
        let mut replaced_keys: Vec<String> = Vec::new();
        for device in devices.iter().filter(|device| same_device(device)) {
            if device.public_key != candidate.public_key
                && !replaced_keys.contains(&device.public_key)
            {
                replaced_keys.push(device.public_key.clone());
            }
        }
        let mut next: Vec<StoredDevice> = devices
            .into_iter()
            .filter(|device| !same_device(device))
            .collect();
        next.push(StoredDevice {
            user_id: user_id.to_owned(),
            device_id: candidate.device_id.clone(),
            device_name: candidate.device_name.clone(),
            public_key: candidate.public_key.clone(),
            paired_at: now,
            last_seen_at: now,
        });
        self.persist(next)?;
        // 只有新名单已经成为持久事实后才断旧 key；写失败时旧流与旧信任都保持原样。
        // 写入期间换了账号时，旧账号的流已由换账号流程关闭，不能误断新账号里相同公钥的流。
        if self.host.user_id().as_deref() == Some(user_id) {
            for public_key in &replaced_keys {
                replaced(public_key);
            }
        }
        Ok(())
    }

    fn persist(&self, next: Vec<StoredDevice>) -> anyhow::Result<()> {
        let revocations = self.state.lock().unwrap().revocations.clone();
        self.host.save(&next, &revocations)?;
        self.state.lock().unwrap().devices = next;
        self.host.changed();
        Ok(())
    }

    /// 在名单的锁里调用。移除记录只是提示：内存里已经生效，写失败不回滚（宿主记日志），下一次写名单时会一并写上。
    fn write_revocations(&self) {
        let (devices, revocations) = {
            let state = self.state.lock().unwrap();
            (state.devices.clone(), state.revocations.clone())
        };
        let _ = self.host.save(&devices, &revocations);
    }
}

/// 这个账号是否在冷却中；顺带丢掉窗口外的输错记录，记录不会无限增长。
fn cooling_down(state: &mut State, user_id: &str, now: u64) -> bool {
    let since = now.saturating_sub(MISMATCH_WINDOW_MS);
    state.mismatches.retain(|(_, at)| *at > since);
    state
        .mismatches
        .iter()
        .filter(|(item, _)| item == user_id)
        .count()
        >= MAX_MISMATCHES
}

/// 比对输入与握手算出的验证码；忽略输入里的空白（界面按 3 位一组显示时可能带空格），逐字节比较不提前返回。
fn same_code(input: &str, expected: &str) -> bool {
    let input: Vec<u8> = input
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    let expected = expected.as_bytes();
    if input.len() != expected.len() {
        return false;
    }
    input
        .iter()
        .zip(expected)
        .fold(0u8, |diff, (a, b)| diff | (a ^ b))
        == 0
}
