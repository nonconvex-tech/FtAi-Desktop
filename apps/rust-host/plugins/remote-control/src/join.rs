//! 用添加码把一台新机器接进来（docs/rust-host/remote-control.md「开关、配对与添加码」）：桌面端生成添加码放进安装命令，新机器上的
//! `ftai setup` 拿它登录、配对，全程不用人工抄验证码。
//!
//! 添加码是 32 字节随机数（[`JoinCode`]，写作 43 个字符的 base64url），只在桌面端与新机器之间经用户复制的命令传递，
//! 一次有效。由它派生两样互不相干的东西：
//!
//! - 登记标识：交给账号服务，把新机器发起的设备登录与桌面端的这次添加对上（登录仍要用户在浏览器里确认）。
//! - 配对密钥：不离开这两台机器。握手完成后双方各自用它对这条通道的绑定值（[`crate::e2e::SessionKeys::binding`]）出示证明
//!   （[`proof`]）：控制端的放在 reveal 里，被控端的放在 ready 里。中转冒充任何一端时两边的绑定值不同，没有配对密钥算不出
//!   对得上的证明；密钥有 256 位，截到证明也推不出来。它代替的是人工比对 6 位验证码，强度只高不低。
//!
//! 被控端一侧（[`Invitation`]）：`ftaiRemoteControl.join` 时备好，证明对上的那台设备直接记进已配对名单；证明不对时这次
//! 添加作废（按输错验证码计入限频），之后照常走人工配对。配对之后控制端经 `join/complete` 说明要不要共享本机附加凭据，
//! 迟迟不来按不共享收尾。状态经 `watch` 的 `join` 给命令行看。

use std::sync::Mutex;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use tokio::time::Instant;
use ts_rs::TS;

use crate::e2e::{Key, random_secret, same_bytes};

const ENROLLMENT_INFO: &[u8] = b"ftai-join-v1 enrollment";
const PAIRING_INFO: &[u8] = b"ftai-join-v1 pairing";
const CONTROLLER_PROOF_INFO: &[u8] = b"ftai-join-v1 controller proof";
const HOST_PROOF_INFO: &[u8] = b"ftai-join-v1 host proof";

/// 添加码多久有效：与账号服务的登记、设备登录的验证码同为 10 分钟。
pub const JOIN_TTL: Duration = Duration::from_secs(600);
/// 配对上之后等控制端说明要不要共享 Key 的时间，过了按不共享收尾。
pub const KEY_GRACE: Duration = Duration::from_secs(30);

/// 添加码。不实现 `Debug`，免得被打进日志。
pub struct JoinCode(Key);

impl JoinCode {
    pub fn generate() -> Option<JoinCode> {
        random_secret().ok().map(JoinCode)
    }

    /// 读用户粘贴的命令里带来的添加码；不是 32 字节的 base64url 时为 None。
    pub fn parse(text: &str) -> Option<JoinCode> {
        let bytes = URL_SAFE_NO_PAD.decode(text.trim()).ok()?;
        Key::try_from(bytes).ok().map(JoinCode)
    }

    pub fn encode(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.0)
    }

    fn derive(&self, info: &[u8]) -> Key {
        let mut derived = [0; 32];
        Hkdf::<Sha256>::new(None, &self.0)
            .expand(info, &mut derived)
            .expect("32 bytes is within the HKDF-SHA256 output limit");
        derived
    }

    /// 交给账号服务的登记标识：64 位小写十六进制。从它推不回添加码，也推不出配对密钥。
    pub fn enrollment(&self) -> String {
        self.derive(ENROLLMENT_INFO)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    pub fn pairing_key(&self) -> Key {
        self.derive(PAIRING_INFO)
    }
}

/// 证明是哪一端出示的：两端的证明不同，一端的不能被原样弹回去冒充另一端。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Controller,
    Host,
}

/// 持有配对密钥的一端对这条通道出示的证明。
pub fn proof(pairing_key: &Key, binding: &Key, side: Side) -> Key {
    let info = match side {
        Side::Controller => CONTROLLER_PROOF_INFO,
        Side::Host => HOST_PROOF_INFO,
    };
    let mut derived = [0; 32];
    Hkdf::<Sha256>::new(Some(binding), pairing_key)
        .expand(info, &mut derived)
        .expect("32 bytes is within the HKDF-SHA256 output limit");
    derived
}

/// 这次添加进行到哪一步（`watch` 状态的 `join.status`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemoteJoinStatus")]
pub enum JoinStatus {
    /// 备好了，等那台桌面端连上来。
    Waiting,
    /// 已配对，`credential` 是附加凭据的去向。
    Paired,
    /// 连上来的设备证明不对，这次添加作废。
    Failed,
    /// 没等到。
    Expired,
}

/// 控制端共享的附加凭据去向。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemoteJoinKey")]
pub enum JoinKey {
    /// 控制端没共享。
    None,
    /// 校验通过，已存下。
    Stored,
    /// 共享了，但校验没过，没存。
    Rejected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "RemoteJoinState")]
pub struct JoinState {
    pub status: JoinStatus,
    /// `paired` 时有意义。
    pub credential: JoinKey,
}

/// 握手带来的证明核对的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JoinCheck {
    /// 没有备着的添加码（没用过、已用掉或已过期）：证明不看，照常配对。
    NotJoining,
    /// 证明对上了，带着要回给控制端的证明。
    Accepted(Key),
    /// 证明不对。
    Rejected,
}

enum Phase {
    Waiting {
        deadline: Instant,
    },
    /// 证明对上了，等这台设备的 `join/complete`。
    Joined {
        public_key: String,
        deadline: Instant,
    },
    /// 正在校验、保存它共享的 Key。
    Completing {
        public_key: String,
    },
    Done(JoinStatus, JoinKey),
}

struct Armed {
    pairing_key: Key,
    phase: Phase,
}

impl Armed {
    /// 过了期限的阶段在读到时收尾；到点时调用方另有定时器通知界面来读（见 [`Invitation`]）。
    fn settle(&mut self) {
        let now = Instant::now();
        match &self.phase {
            Phase::Waiting { deadline } if now >= *deadline => {
                self.phase = Phase::Done(JoinStatus::Expired, JoinKey::None);
            }
            Phase::Joined { deadline, .. } if now >= *deadline => {
                self.phase = Phase::Done(JoinStatus::Paired, JoinKey::None);
            }
            _ => {}
        }
    }
}

/// 被控端备着的一次添加。同一时刻只有一次，新的顶掉旧的。只记状态、不带定时器：[`JOIN_TTL`]、[`KEY_GRACE`] 到点时由
/// 调用方通知界面重读状态，过期在读到时算出。
#[derive(Default)]
pub struct Invitation {
    armed: Mutex<Option<Armed>>,
}

impl Invitation {
    pub fn arm(&self, pairing_key: Key) {
        *self.armed.lock().unwrap() = Some(Armed {
            pairing_key,
            phase: Phase::Waiting {
                deadline: Instant::now() + JOIN_TTL,
            },
        });
    }

    pub fn clear(&self) {
        self.armed.lock().unwrap().take();
    }

    /// 核对握手带来的证明。对上了就认定这台设备（`public_key`，长期公钥的 base64）；它在 `join/complete` 之前重新握手时
    /// 证明照样认。不对时这次添加作废。
    pub fn check(&self, public_key: &str, binding: &Key, shown: &Key) -> JoinCheck {
        let mut armed = self.armed.lock().unwrap();
        let Some(armed) = armed.as_mut() else {
            return JoinCheck::NotJoining;
        };
        armed.settle();
        match &armed.phase {
            Phase::Waiting { .. } => {}
            Phase::Joined {
                public_key: joined, ..
            } if joined == public_key => {}
            _ => return JoinCheck::NotJoining,
        }
        if !same_bytes(shown, &proof(&armed.pairing_key, binding, Side::Controller)) {
            armed.phase = Phase::Done(JoinStatus::Failed, JoinKey::None);
            return JoinCheck::Rejected;
        }
        armed.phase = Phase::Joined {
            public_key: public_key.to_owned(),
            deadline: Instant::now() + KEY_GRACE,
        };
        JoinCheck::Accepted(proof(&armed.pairing_key, binding, Side::Host))
    }

    /// 证明对上了，但这台设备没能记进已配对名单：这次添加作废。
    pub fn abandon(&self, public_key: &str) {
        let mut armed = self.armed.lock().unwrap();
        if let Some(armed) = armed.as_mut()
            && matches!(&armed.phase, Phase::Joined { public_key: joined, .. } if joined == public_key)
        {
            armed.phase = Phase::Done(JoinStatus::Failed, JoinKey::None);
        }
    }

    /// 这台设备发来 `join/complete`：是刚认定的那台、还在等它时返回 true 并进入收尾，之后只认 [`Invitation::complete`]。
    pub fn begin_completion(&self, public_key: &str) -> bool {
        let mut armed = self.armed.lock().unwrap();
        let Some(armed) = armed.as_mut() else {
            return false;
        };
        armed.settle();
        if !matches!(&armed.phase, Phase::Joined { public_key: joined, .. } if joined == public_key)
        {
            return false;
        }
        armed.phase = Phase::Completing {
            public_key: public_key.to_owned(),
        };
        true
    }

    pub fn complete(&self, public_key: &str, key: JoinKey) {
        let mut armed = self.armed.lock().unwrap();
        if let Some(armed) = armed.as_mut()
            && matches!(&armed.phase, Phase::Completing { public_key: joined } if joined == public_key)
        {
            armed.phase = Phase::Done(JoinStatus::Paired, key);
        }
    }

    /// 没备过时为 None。配对上、还没等到 `join/complete` 时仍是 `waiting`：命令行要等 Key 的去向定了再往下走。
    pub fn state(&self) -> Option<JoinState> {
        let mut armed = self.armed.lock().unwrap();
        let armed = armed.as_mut()?;
        armed.settle();
        let (status, credential) = match armed.phase {
            Phase::Done(status, key) => (status, key),
            _ => (JoinStatus::Waiting, JoinKey::None),
        };
        Some(JoinState { status, credential })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BINDING: Key = [7; 32];

    fn armed() -> (Invitation, Key) {
        let code = JoinCode::generate().unwrap();
        let invitation = Invitation::default();
        invitation.arm(code.pairing_key());
        (invitation, code.pairing_key())
    }

    fn status(invitation: &Invitation) -> (JoinStatus, JoinKey) {
        let state = invitation.state().unwrap();
        (state.status, state.credential)
    }

    #[test]
    fn a_join_code_round_trips_and_derives_unrelated_values() {
        let code = JoinCode::generate().unwrap();
        let text = code.encode();
        assert_eq!(text.len(), 43);
        let parsed = JoinCode::parse(&format!(" {text}\n")).unwrap();
        assert_eq!(parsed.enrollment(), code.enrollment());
        assert_eq!(parsed.pairing_key(), code.pairing_key());
        assert_eq!(code.enrollment().len(), 64);
        assert!(
            code.enrollment()
                .chars()
                .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
        );
        assert!(JoinCode::parse("not a code").is_none());
        assert!(JoinCode::parse(&text[1..]).is_none());
    }

    #[test]
    fn the_two_sides_show_different_proofs_bound_to_the_channel() {
        let key = JoinCode::generate().unwrap().pairing_key();
        let controller = proof(&key, &BINDING, Side::Controller);
        assert_ne!(controller, proof(&key, &BINDING, Side::Host));
        assert_ne!(controller, proof(&key, &[8; 32], Side::Controller));
        assert_ne!(controller, proof(&[1; 32], &BINDING, Side::Controller));
    }

    #[tokio::test(start_paused = true)]
    async fn a_matching_proof_joins_the_device_and_completion_records_the_key() {
        let (invitation, key) = armed();
        assert_eq!(status(&invitation), (JoinStatus::Waiting, JoinKey::None));
        let shown = proof(&key, &BINDING, Side::Controller);
        assert_eq!(
            invitation.check("device", &BINDING, &shown),
            JoinCheck::Accepted(proof(&key, &BINDING, Side::Host))
        );
        // 配对上了，Key 的去向没定之前仍在等
        assert_eq!(status(&invitation), (JoinStatus::Waiting, JoinKey::None));
        assert!(!invitation.begin_completion("another"));
        assert!(invitation.begin_completion("device"));
        assert!(!invitation.begin_completion("device"));
        invitation.complete("device", JoinKey::Stored);
        assert_eq!(status(&invitation), (JoinStatus::Paired, JoinKey::Stored));
        // 用掉之后证明不再看
        assert_eq!(
            invitation.check("device", &BINDING, &shown),
            JoinCheck::NotJoining
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_wrong_proof_voids_the_invitation() {
        let (invitation, key) = armed();
        assert_eq!(
            invitation.check("device", &BINDING, &[0; 32]),
            JoinCheck::Rejected
        );
        assert_eq!(status(&invitation), (JoinStatus::Failed, JoinKey::None));
        let shown = proof(&key, &BINDING, Side::Controller);
        assert_eq!(
            invitation.check("device", &BINDING, &shown),
            JoinCheck::NotJoining
        );
    }

    #[tokio::test(start_paused = true)]
    async fn the_joined_device_may_handshake_again_but_no_other_device() {
        let (invitation, key) = armed();
        let shown = proof(&key, &BINDING, Side::Controller);
        assert!(matches!(
            invitation.check("device", &BINDING, &shown),
            JoinCheck::Accepted(_)
        ));
        assert_eq!(
            invitation.check("another", &BINDING, &shown),
            JoinCheck::NotJoining
        );
        assert!(matches!(
            invitation.check("device", &BINDING, &shown),
            JoinCheck::Accepted(_)
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn waiting_expires_and_a_silent_controller_counts_as_not_sharing() {
        let (invitation, key) = armed();
        tokio::time::advance(JOIN_TTL).await;
        assert_eq!(status(&invitation), (JoinStatus::Expired, JoinKey::None));

        let (invitation, key2) = armed();
        let _ = key;
        let shown = proof(&key2, &BINDING, Side::Controller);
        assert!(matches!(
            invitation.check("device", &BINDING, &shown),
            JoinCheck::Accepted(_)
        ));
        tokio::time::advance(KEY_GRACE).await;
        assert_eq!(status(&invitation), (JoinStatus::Paired, JoinKey::None));
        assert!(!invitation.begin_completion("device"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_device_that_could_not_be_saved_voids_the_invitation() {
        let (invitation, key) = armed();
        let shown = proof(&key, &BINDING, Side::Controller);
        assert!(matches!(
            invitation.check("device", &BINDING, &shown),
            JoinCheck::Accepted(_)
        ));
        invitation.abandon("another");
        assert_eq!(status(&invitation), (JoinStatus::Waiting, JoinKey::None));
        invitation.abandon("device");
        assert_eq!(status(&invitation), (JoinStatus::Failed, JoinKey::None));
    }
}
