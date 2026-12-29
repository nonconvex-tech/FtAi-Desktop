//! 远程控制的端到端加密，照 0.12 的 e2e.ts：握手报文、会话密钥派生、6 位验证码与帧加解密（桌面端一侧）。
//!
//! 线上格式与小程序 `src/services/remoteE2e.ts`、0.12 的 e2e.ts 逐字节一致（tests/e2e.rs 与它们用同一组固定向量）；改动
//! 常量、拼接顺序或编码时各端同步修改。
//!
//! 握手（三条报文，都伪装成 JSON-RPC 通知，中转服务端原样转发、看不到内容）：
//!
//! 1. 手机 → 桌面 `e2e/hello`：设备标识、长期公钥 C、对临时公钥 c 与随机数 nc 的承诺 H(c ‖ nc)；
//! 2. 桌面 → 手机 `e2e/hello`：桌面端长期公钥 D、临时公钥 d、随机数 nd、该设备是否已受信任、本机要不要配对；
//! 3. 手机 → 桌面 `e2e/reveal`：揭示 c 与 nc，桌面端校验承诺。
//!
//! 手机的 hello 可带 `features`（字符串数组）声明它认得的新能力，旧版手机不带。它不进握手哈希：中转删掉它只会让
//! 桌面端改用旧版也认得的错误码（文案没那么准确），配对能否成功、验证码怎么比对都不受影响；换来的是新旧两端能各自先发版。
//!
//! 双方算 ee = DH(c, d)、es = DH(c, D)、se = DH(C, d)，以全部报文字段的哈希为盐做 HKDF，得到两个方向的
//! ChaCha20-Poly1305 密钥与验证码。es/se 把双方长期身份绑进密钥：只有真正持有长期私钥的一方才解得开后续帧。
//! 承诺让冒充两端的中转无法挑选随机数去凑出相同的验证码，只剩百万分之一的碰运气概率。
//!
//! 同一次派生还多出 32 字节的会话绑定值（[`SessionKeys::binding`]），只有这条通道的两端算得出，中转冒充时两边的值不同。
//! 用添加码自动配对（[`crate::join`]）时，双方各自用添加码派生的密钥对它出示证明，代替人工比对验证码。它排在原有的 68 字节
//! 之后，HKDF 的输出按前缀一致，会话密钥与验证码不变，小程序不受影响。
//!
//! 加密帧 `e2e/msg { n, ct }`：每个方向独立的计数器 n 从 0 递增，nonce = 4 字节 0 ‖ n 的 8 字节大端；
//! 接收方丢弃重复（n 小于期望，中转重发）、拒绝跳号（n 大于期望，帧被丢弃或篡改）。

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key as AeadKey, Nonce};
use hkdf::Hkdf;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};

use crate::envelope::JsonRpcMessage;

pub const E2E_VERSION: u64 = 1;
pub const E2E_HELLO: &str = "e2e/hello";
pub const E2E_REVEAL: &str = "e2e/reveal";
pub const E2E_MSG: &str = "e2e/msg";
pub const E2E_ERROR: &str = "e2e/error";
/// 通道就绪（已受信任或本机已允许）后桌面端发出的第一条加密消息。
pub const E2E_READY: &str = "e2e/ready";
/// reveal 与 ready 里添加码证明的字段名（[`crate::join`]）：reveal 里是控制端的，ready 里是被控端的。不带就是普通配对。
pub const E2E_JOIN_PROOF: &str = "joinProof";

const LABEL: &str = "ftai-remote-e2e-v1";
const COMMIT_INFO: &str = "ftai-remote-e2e-v1 commit";
const SESSION_INFO: &str = "ftai-remote-e2e-v1 session";
const AAD_CLIENT_TO_DESKTOP: &[u8] = b"ftai-remote-e2e-v1 c2s";
const AAD_DESKTOP_TO_CLIENT: &[u8] = b"ftai-remote-e2e-v1 s2c";
/// 设备标识与名称最多 64 个字符：设备名会显示在本机确认框里。
const MAX_DEVICE_FIELD_CHARS: usize = 64;
/// 手机认得 `pairingMismatch`：输错验证码时提示重新配对，而不是当成本机拒绝、隐藏这台电脑。
pub const E2E_FEATURE_PAIRING_MISMATCH: &str = "pairingMismatch";
/// hello 里 features 只取前几个、每个限长：它来自不可信的一端，只用来查认不认得某个能力。
const MAX_FEATURES: usize = 16;
const MAX_FEATURE_CHARS: usize = 64;
/// 小程序与 0.12 的计数器是 JS 数字：超过安全整数就不能再递增（实际到不了）。
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const TAG_BYTES: usize = 16;

/// X25519 的私钥、公钥与 32 字节随机数。
pub type Key = [u8; 32];

/// 发给手机的明文错误码：只是枚举值，不带自然语言与任何敏感信息。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum E2eErrorCode {
    UnsupportedVersion,
    HandshakeFailed,
    PairingRejected,
    /// 本机输入的验证码不一致；只发给在 hello 里声明了 [`E2E_FEATURE_PAIRING_MISMATCH`] 的手机。
    PairingMismatch,
    PairingExpired,
    PairingBusy,
    DeviceRevoked,
}

/// 一帧密文：`e2e/msg` 的参数。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EncryptedFrame {
    pub n: u64,
    pub ct: String,
}

/// 32 字节系统随机数（私钥与握手随机数）。取不到时握手按失败处理，不退回弱随机。
pub fn random_secret() -> Result<Key, E2eErrorCode> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| E2eErrorCode::HandshakeFailed)?;
    Ok(bytes)
}

pub fn public_key_of(secret: &Key) -> Key {
    PublicKey::from(&StaticSecret::from(*secret)).to_bytes()
}

fn dh(secret: &Key, public_key: &Key) -> Result<Key, E2eErrorCode> {
    let shared = StaticSecret::from(*secret).diffie_hellman(&PublicKey::from(*public_key));
    // 低阶点会让共享密钥退化为全零，中转借此能强制已知密钥，必须拒绝
    if !shared.was_contributory() {
        return Err(E2eErrorCode::HandshakeFailed);
    }
    Ok(shared.to_bytes())
}

pub fn encode_key(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

/// 报文里的 32 字节值：必须是规范的 base64（再编码一遍与原文相同），否则握手失败。
pub fn decode_key(value: Option<&Value>) -> Result<Key, E2eErrorCode> {
    let text = value
        .and_then(Value::as_str)
        .ok_or(E2eErrorCode::HandshakeFailed)?;
    let bytes = STANDARD
        .decode(text)
        .map_err(|_| E2eErrorCode::HandshakeFailed)?;
    let key: Key = bytes
        .try_into()
        .map_err(|_| E2eErrorCode::HandshakeFailed)?;
    if encode_key(&key) != text {
        return Err(E2eErrorCode::HandshakeFailed);
    }
    Ok(key)
}

/// JS `trim()` 去掉的字符：比 `char::is_whitespace` 多认 BOM、少认 U+0085。握手哈希用清洗后的值，两端必须一致。
fn js_whitespace(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// 与小程序一致：去掉控制字符、取前 64 个字符、去首尾空白。
pub fn sanitize_device_field(value: &str) -> String {
    let kept: String = value
        .chars()
        .filter(|c| !matches!(u32::from(*c), 0..=0x1f | 0x7f..=0x9f))
        .take(MAX_DEVICE_FIELD_CHARS)
        .collect();
    kept.trim_matches(js_whitespace).to_owned()
}

/// 报文里的设备字段：不是字符串时当作空。
fn device_field(params: &Value, key: &str) -> String {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(sanitize_device_field)
        .unwrap_or_default()
}

pub fn commitment(client_eph: &[u8], nonce: &[u8]) -> Key {
    Sha256::new()
        .chain_update(COMMIT_INFO)
        .chain_update(client_eph)
        .chain_update(nonce)
        .finalize()
        .into()
}

/// 握手里双方都看得到的全部字段，哈希后作为 HKDF 的盐。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Transcript {
    pub device_id: String,
    pub device_name: String,
    pub client_static: Key,
    pub commitment: Key,
    pub desktop_static: Key,
    pub desktop_eph: Key,
    pub desktop_nonce: Key,
    pub client_eph: Key,
    pub client_nonce: Key,
}

fn length_prefixed(value: &str) -> Vec<u8> {
    let mut bytes = (value.len() as u32).to_be_bytes().to_vec();
    bytes.extend_from_slice(value.as_bytes());
    bytes
}

fn transcript_hash(t: &Transcript) -> Key {
    Sha256::new()
        .chain_update(LABEL)
        .chain_update(length_prefixed(&t.device_id))
        .chain_update(length_prefixed(&t.device_name))
        .chain_update(t.client_static)
        .chain_update(t.commitment)
        .chain_update(t.desktop_static)
        .chain_update(t.desktop_eph)
        .chain_update(t.desktop_nonce)
        .chain_update(t.client_eph)
        .chain_update(t.client_nonce)
        .finalize()
        .into()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionKeys {
    pub client_to_desktop: Key,
    pub desktop_to_client: Key,
    pub verification_code: String,
    /// 这条通道的绑定值（见模块说明）。
    pub binding: Key,
}

fn derive_session(t: &Transcript, ee: Key, es: Key, se: Key) -> SessionKeys {
    let ikm = [ee, es, se].concat();
    let salt = transcript_hash(t);
    let mut okm = [0; 100];
    Hkdf::<Sha256>::new(Some(&salt), &ikm)
        .expand(SESSION_INFO.as_bytes(), &mut okm)
        .expect("100 bytes is within the HKDF-SHA256 output limit");
    let code = u32::from_be_bytes([okm[64], okm[65], okm[66], okm[67]]) % 1_000_000;
    SessionKeys {
        client_to_desktop: okm[..32].try_into().unwrap(),
        desktop_to_client: okm[32..64].try_into().unwrap(),
        verification_code: format!("{code:06}"),
        binding: okm[68..].try_into().unwrap(),
    }
}

/// 桌面端视角：自己的长期 / 临时私钥配手机的公钥。
pub fn derive_desktop_session(
    desktop_static: &Key,
    desktop_eph: &Key,
    t: &Transcript,
) -> Result<SessionKeys, E2eErrorCode> {
    let ee = dh(desktop_eph, &t.client_eph)?;
    let es = dh(desktop_static, &t.client_eph)?;
    let se = dh(desktop_eph, &t.client_static)?;
    Ok(derive_session(t, ee, es, se))
}

/// 手机视角，只给测试、固定向量与互通测试用（真实手机端在小程序里）。
pub fn derive_client_session(
    client_static: &Key,
    client_eph: &Key,
    t: &Transcript,
) -> Result<SessionKeys, E2eErrorCode> {
    let ee = dh(client_eph, &t.desktop_eph)?;
    let es = dh(client_eph, &t.desktop_static)?;
    let se = dh(client_static, &t.desktop_eph)?;
    Ok(derive_session(t, ee, es, se))
}

// ---- 帧加解密 ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    ClientToDesktop,
    DesktopToClient,
}

impl Direction {
    fn aad(self) -> &'static [u8] {
        match self {
            Direction::ClientToDesktop => AAD_CLIENT_TO_DESKTOP,
            Direction::DesktopToClient => AAD_DESKTOP_TO_CLIENT,
        }
    }
}

fn frame_nonce(counter: u64) -> [u8; 12] {
    let mut nonce = [0; 12];
    nonce[4..].copy_from_slice(&counter.to_be_bytes());
    nonce
}

/// 单向发送端：计数器只增不减，同一密钥下 nonce 永不重复。
pub struct FrameSealer {
    cipher: ChaCha20Poly1305,
    direction: Direction,
    counter: u64,
}

impl FrameSealer {
    pub fn new(key: &Key, direction: Direction) -> FrameSealer {
        FrameSealer {
            cipher: ChaCha20Poly1305::new(AeadKey::from_slice(key)),
            direction,
            counter: 0,
        }
    }

    pub fn seal(&mut self, plaintext: &[u8]) -> anyhow::Result<EncryptedFrame> {
        let n = self.counter;
        if n >= MAX_SAFE_INTEGER {
            anyhow::bail!("frame counter exhausted");
        }
        let payload = Payload {
            msg: plaintext,
            aad: self.direction.aad(),
        };
        let ct = self
            .cipher
            .encrypt(Nonce::from_slice(&frame_nonce(n)), payload)
            .map_err(|_| anyhow::anyhow!("frame encryption failed"))?;
        self.counter += 1;
        Ok(EncryptedFrame {
            n,
            ct: STANDARD.encode(ct),
        })
    }
}

/// JS 的安全整数（`Number.isSafeInteger`）：整数值的 JSON 数字，写成 `1.0` 也算。
fn safe_integer(value: Option<&Value>) -> Option<i64> {
    let number = value?.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER as f64).then_some(number as i64)
}

/// 单向接收端。
pub struct FrameOpener {
    cipher: ChaCha20Poly1305,
    direction: Direction,
    counter: u64,
}

impl FrameOpener {
    pub fn new(key: &Key, direction: Direction) -> FrameOpener {
        FrameOpener {
            cipher: ChaCha20Poly1305::new(AeadKey::from_slice(key)),
            direction,
            counter: 0,
        }
    }

    /// 解开一帧（`e2e/msg` 的参数）。重复帧（中转重发）返回 None，调用方直接丢弃；跳号、格式不对或认证失败
    /// （密钥不符、被篡改）报错，计数器不动。
    pub fn open(&mut self, frame: &Value) -> anyhow::Result<Option<Vec<u8>>> {
        let (Some(n), Some(ct)) = (
            safe_integer(frame.get("n")),
            frame.get("ct").and_then(Value::as_str),
        ) else {
            anyhow::bail!("invalid frame");
        };
        if n < self.counter as i64 {
            return Ok(None);
        }
        if n > self.counter as i64 {
            anyhow::bail!("frame sequence gap");
        }
        let bytes = STANDARD
            .decode(ct)
            .map_err(|_| anyhow::anyhow!("invalid frame"))?;
        if bytes.len() < TAG_BYTES {
            anyhow::bail!("invalid frame");
        }
        let payload = Payload {
            msg: &bytes,
            aad: self.direction.aad(),
        };
        let plaintext = self
            .cipher
            .decrypt(Nonce::from_slice(&frame_nonce(self.counter)), payload)
            .map_err(|_| anyhow::anyhow!("frame authentication failed"))?;
        self.counter += 1;
        Ok(Some(plaintext))
    }
}

// ---- 桌面端握手步骤 ----

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientHello {
    pub device_id: String,
    pub device_name: String,
    pub client_static: Key,
    pub commitment: Key,
    /// 手机声明认得的能力（见模块说明），不参与密钥派生。
    pub features: Vec<String>,
}

/// 回了 hello、等 reveal 的中间态。
pub struct PendingHandshake {
    pub hello: ClientHello,
    pub desktop_static: Key,
    desktop_eph_secret: Key,
    pub desktop_eph: Key,
    pub desktop_nonce: Key,
    pub device_trusted: bool,
}

pub struct EstablishedChannel {
    pub hello: ClientHello,
    pub device_trusted: bool,
    pub verification_code: String,
    pub binding: Key,
    pub sealer: FrameSealer,
    pub opener: FrameOpener,
}

pub fn notification(method: &str, params: Value) -> JsonRpcMessage {
    let Value::Object(message) = json!({ "method": method, "params": params }) else {
        unreachable!()
    };
    message
}

pub fn error_frame(code: E2eErrorCode) -> JsonRpcMessage {
    notification(E2E_ERROR, json!({ "code": code }))
}

/// 没有 `id` 的 `method` 通知（握手报文与加密帧都是）。
pub fn is_notification(message: &JsonRpcMessage, method: &str) -> bool {
    message.get("method").and_then(Value::as_str) == Some(method) && !message.contains_key("id")
}

pub fn is_e2e_hello(message: &JsonRpcMessage) -> bool {
    is_notification(message, E2E_HELLO)
}

/// 不是数组或元素不是字符串都只当没声明，不因此拒绝握手：旧版手机根本不带这个字段。
fn features(params: &Value) -> Vec<String> {
    let Some(items) = params.get("features").and_then(Value::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .take(MAX_FEATURES)
        .filter_map(Value::as_str)
        .filter(|item| item.chars().count() <= MAX_FEATURE_CHARS)
        .map(str::to_owned)
        .collect()
}

/// 处理手机的 hello。`identity` 是桌面端长期私钥，`is_trusted` 按设备长期公钥（base64）判断是否已配对。
/// 返回中间态与要回给手机的 hello；版本不支持或报文不合法时报对应的错误码。
pub fn start_handshake(
    identity: &Key,
    params: &Value,
    is_trusted: impl FnOnce(&str) -> bool,
) -> Result<(PendingHandshake, JsonRpcMessage), E2eErrorCode> {
    start_handshake_with_pairing(identity, params, true, is_trusted)
}

/// 同 [`start_handshake`]，并在 `e2e/hello` 响应中显式携带 `pairingRequired`，让控制端区分
/// 「对方开启了免配对直连（`--pairing none`）」与「本地丢失历史配对指纹（`pinMissing`）」。
pub fn start_handshake_with_pairing(
    identity: &Key,
    params: &Value,
    pairing_required: bool,
    is_trusted: impl FnOnce(&str) -> bool,
) -> Result<(PendingHandshake, JsonRpcMessage), E2eErrorCode> {
    // 同 JS 的 `version !== 1`：只认数值 1
    if params.get("version").and_then(Value::as_f64) != Some(E2E_VERSION as f64) {
        return Err(E2eErrorCode::UnsupportedVersion);
    }
    let device_id = device_field(params, "deviceId");
    if device_id.is_empty() {
        return Err(E2eErrorCode::HandshakeFailed);
    }
    let hello = ClientHello {
        device_id,
        device_name: device_field(params, "deviceName"),
        client_static: decode_key(params.get("clientStatic"))?,
        commitment: decode_key(params.get("commitment"))?,
        features: features(params),
    };
    let desktop_eph_secret = random_secret()?;
    let device_trusted = is_trusted(&encode_key(&hello.client_static));
    let pending = PendingHandshake {
        hello,
        desktop_static: public_key_of(identity),
        desktop_eph: public_key_of(&desktop_eph_secret),
        desktop_eph_secret,
        desktop_nonce: random_secret()?,
        device_trusted,
    };
    let reply = notification(
        E2E_HELLO,
        json!({
            "version": E2E_VERSION,
            "desktopStatic": encode_key(&pending.desktop_static),
            "desktopEph": encode_key(&pending.desktop_eph),
            "nonce": encode_key(&pending.desktop_nonce),
            "deviceTrusted": pending.device_trusted,
            "pairingRequired": pairing_required,
        }),
    );
    Ok((pending, reply))
}

/// 常数时间比较，不按第一个不同的字节提前返回。
pub(crate) fn same_bytes(a: &Key, b: &Key) -> bool {
    a.iter().zip(b).fold(0, |diff, (x, y)| diff | (x ^ y)) == 0
}

/// 处理手机的 reveal：校验承诺并派生会话。承诺不符（看到桌面端随机数之后换了临时公钥）或报文不合法时握手失败。
pub fn finish_handshake(
    identity: &Key,
    pending: PendingHandshake,
    params: &Value,
) -> Result<EstablishedChannel, E2eErrorCode> {
    let client_eph = decode_key(params.get("clientEph"))?;
    let client_nonce = decode_key(params.get("nonce"))?;
    if !same_bytes(
        &commitment(&client_eph, &client_nonce),
        &pending.hello.commitment,
    ) {
        return Err(E2eErrorCode::HandshakeFailed);
    }
    let keys = derive_desktop_session(
        identity,
        &pending.desktop_eph_secret,
        &Transcript {
            device_id: pending.hello.device_id.clone(),
            device_name: pending.hello.device_name.clone(),
            client_static: pending.hello.client_static,
            commitment: pending.hello.commitment,
            desktop_static: pending.desktop_static,
            desktop_eph: pending.desktop_eph,
            desktop_nonce: pending.desktop_nonce,
            client_eph,
            client_nonce,
        },
    )?;
    Ok(EstablishedChannel {
        hello: pending.hello,
        device_trusted: pending.device_trusted,
        verification_code: keys.verification_code,
        binding: keys.binding,
        sealer: FrameSealer::new(&keys.desktop_to_client, Direction::DesktopToClient),
        opener: FrameOpener::new(&keys.client_to_desktop, Direction::ClientToDesktop),
    })
}
