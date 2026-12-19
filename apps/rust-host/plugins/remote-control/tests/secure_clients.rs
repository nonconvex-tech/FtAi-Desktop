//! 虚拟客户端的端到端加密，照 0.12 的 secure-clients.test.ts（它对照旧版 Rust 的 e2e/tracker_tests.rs）：明文一律拒绝；
//! 没配对的手机握手后等本机确认，期间收发不了业务消息；允许后加密的 initialize 解开交给 JSON-RPC，回复加密发出；
//! 已配对的手机免确认；移除设备即断开，移除时不在线的手机下次连上来被告知已移除（一次）；拒绝、过期、破坏承诺的握手
//! 不建连接；解不开的帧只关掉这条流。不要求配对时没配对的手机直接就绪、不记进名单，改回要求配对时被断开并重新走配对。
//! 另测握手中的流数上限、同一条流重新握手、重复帧与跳号。
//!
//! 等本机确认的请求与集线器里一样在锁外发起、结论回来再交给虚拟客户端（[`Desk`] 是只管这件事的小集线器）。

mod common;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use common::{Host, candidate};
use ftai_plugin_remote_control::clients::{
    CLIENT_IDLE_MS, ClientEvent, ConnId, MAX_HANDSHAKING_STREAMS, RemoteClients, StreamSecurity,
    UNACKED_MAX,
};
use ftai_plugin_remote_control::e2e::{
    Direction, E2E_HELLO, E2E_MSG, E2E_REVEAL, FrameOpener, FrameSealer, Key, Transcript,
    commitment, decode_key, derive_client_session, encode_key, public_key_of, random_secret,
};
use ftai_plugin_remote_control::envelope::{ServerBody, ServerEnvelope, parse_client_envelope};
use ftai_plugin_remote_control::pairing::{
    PAIRING_TTL, PairingAnswer, PairingCandidate, PairingOutcome, PairingRegistry, StoredDevice,
};
use futures::future::BoxFuture;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

fn initialize() -> Value {
    json!({ "id": 1, "method": "initialize", "params": { "clientInfo": { "name": "test", "version": "0" } } })
}

fn e2e_error(code: &str) -> Value {
    json!({ "method": "e2e/error", "params": { "code": code } })
}

/// 桌面端的身份与配对：已配对与否看真的名单，最近连接时间同插件一样放到锁外写；`required` 是本机选的要不要配对。
struct Security {
    identity: Key,
    pairing: Arc<PairingRegistry>,
    required: AtomicBool,
}

impl StreamSecurity for Security {
    fn identity(&self) -> Option<Key> {
        Some(self.identity)
    }

    fn is_trusted(&self, public_key: &str) -> bool {
        self.pairing.is_trusted(public_key)
    }

    fn pairing_required(&self) -> bool {
        self.required.load(Ordering::SeqCst)
    }

    fn seen(&self, public_key: &str) {
        let pairing = self.pairing.clone();
        let public_key = public_key.to_owned();
        tokio::spawn(async move {
            let _ = pairing.seen(&public_key);
        });
    }

    fn take_revocation(&self, public_key: &str) -> bool {
        if !self.pairing.take_revocation(public_key) {
            return false;
        }
        let pairing = self.pairing.clone();
        tokio::spawn(async move { pairing.save_revocations() });
        true
    }

    fn request_pairing(
        &self,
        candidate: PairingCandidate,
        cancel: CancellationToken,
    ) -> BoxFuture<'static, PairingOutcome> {
        Box::pin(self.pairing.request(candidate, cancel))
    }
}

#[derive(Default)]
struct Tracking {
    opened: Vec<ConnId>,
    received: HashMap<ConnId, Vec<Value>>,
    closed: HashSet<ConnId>,
    outcomes: Vec<PairingOutcome>,
}

/// 虚拟客户端与它交回的变化；配对请求在锁外发起，结论回来再交回去。
#[derive(Clone)]
struct Desk {
    clients: Arc<Mutex<RemoteClients>>,
    tracking: Arc<Mutex<Tracking>>,
    security: Arc<Security>,
}

impl Desk {
    fn apply(&self, events: Vec<ClientEvent>) {
        for event in events {
            match event {
                ClientEvent::Opened(conn) => self.tracking.lock().unwrap().opened.push(conn),
                ClientEvent::Received(conn, message) => self
                    .tracking
                    .lock()
                    .unwrap()
                    .received
                    .entry(conn)
                    .or_default()
                    .push(Value::Object(message)),
                ClientEvent::Closed(conn) => {
                    self.tracking.lock().unwrap().closed.insert(conn);
                }
                ClientEvent::PairingRequested(ticket) => {
                    let asking = self
                        .security
                        .request_pairing(ticket.candidate, ticket.cancel);
                    let desk = self.clone();
                    tokio::spawn(async move {
                        let outcome = asking.await;
                        desk.tracking.lock().unwrap().outcomes.push(outcome);
                        let events = desk
                            .clients
                            .lock()
                            .unwrap()
                            .pairing_settled(ticket.id, outcome);
                        desk.apply(events);
                    });
                }
            }
        }
    }

    fn disconnect(&self, public_key: &str) {
        let events = self.clients.lock().unwrap().disconnect_device(public_key);
        self.apply(events);
    }
}

struct Harness {
    desk: Desk,
    sent: Arc<Mutex<Vec<ServerEnvelope>>>,
    host: Arc<Host>,
    pairing: Arc<PairingRegistry>,
    seq: u64,
}

fn harness(devices: Vec<StoredDevice>) -> Harness {
    let host = Host::new("u1", devices.clone());
    let pairing = PairingRegistry::new(host.clone(), devices, Vec::new());
    let security = Arc::new(Security {
        identity: random_secret().unwrap(),
        pairing: pairing.clone(),
        required: AtomicBool::new(true),
    });
    let sent = Arc::new(Mutex::new(Vec::new()));
    let sink = sent.clone();
    let clients = RemoteClients::new(
        Some(security.clone() as Arc<dyn StreamSecurity>),
        move |envelope| sink.lock().unwrap().push(envelope.clone()),
    );
    Harness {
        desk: Desk {
            clients: Arc::new(Mutex::new(clients)),
            tracking: Arc::default(),
            security,
        },
        sent,
        host,
        pairing,
        seq: 0,
    }
}

impl Harness {
    fn deliver(&mut self, message: Value) {
        self.deliver_on(message, "c1", "s1");
    }

    fn deliver_on(&mut self, message: Value, client_id: &str, stream_id: &str) {
        self.seq += 1;
        let frame = json!({ "type": "client_message", "client_id": client_id, "stream_id": stream_id, "seq_id": self.seq, "message": message });
        let envelope = parse_client_envelope(&frame.to_string()).unwrap();
        let events = self.desk.clients.lock().unwrap().handle(envelope, 0);
        self.desk.apply(events);
    }

    /// 发给手机的消息（不分客户端），按发出顺序。
    fn messages(&self) -> Vec<Value> {
        self.sent
            .lock()
            .unwrap()
            .iter()
            .filter_map(|envelope| match &envelope.body {
                ServerBody::ServerMessage { message } => Some(Value::Object(message.clone())),
                _ => None,
            })
            .collect()
    }

    fn last(&self) -> Value {
        self.messages().pop().unwrap()
    }

    fn opened(&self) -> Vec<ConnId> {
        self.desk.tracking.lock().unwrap().opened.clone()
    }

    fn closed(&self, conn: ConnId) -> bool {
        self.desk.tracking.lock().unwrap().closed.contains(&conn)
    }

    fn outcomes(&self) -> Vec<PairingOutcome> {
        self.desk.tracking.lock().unwrap().outcomes.clone()
    }

    fn send(&self, conn: ConnId, message: Value) {
        let Value::Object(message) = message else {
            unreachable!()
        };
        let events = self.desk.clients.lock().unwrap().send(conn, message);
        self.desk.apply(events);
    }

    /// 本机答复第一个待确认的请求：输入的验证码，None 为拒绝（同插件：换了 key 的旧连接在落盘后断开）。
    fn respond(&self, code: Option<&str>) -> PairingAnswer {
        let request_id = self.pairing.pending_requests()[0].request_id.clone();
        self.pairing
            .respond(&request_id, code, |public_key| {
                self.desk.disconnect(public_key)
            })
            .unwrap()
    }

    /// 本机选要不要配对；改成要配对时断开不在名单里的（同插件的 setPairing）。
    fn require_pairing(&self, required: bool) {
        self.desk
            .security
            .required
            .store(required, Ordering::SeqCst);
        if required {
            let events = self
                .desk
                .clients
                .lock()
                .unwrap()
                .close_unpaired(|public_key| self.pairing.is_trusted(public_key));
            self.desk.apply(events);
        }
    }

    /// 本机移除一台设备并断开它；不在线的留移除记录（同插件的 revokeDevice）。
    fn revoke(&self, device_id: &str) {
        let connected = |public_key: &str| self.desk.clients.lock().unwrap().has_device(public_key);
        if let Some(public_key) = self
            .pairing
            .revoke(device_id, |public_key| !connected(public_key))
            .unwrap()
        {
            self.desk.disconnect(&public_key);
        }
    }
}

/// 让锁外等配对结论的任务跑完。
async fn tick() {
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
}

struct Revealing {
    eph: Key,
    nonce: Key,
    commit: Key,
    desktop: Value,
}

/// 测试用手机：持有长期身份，握手后收发加密帧；hello 与 reveal 可分开以覆盖撤销竞态。
struct Phone {
    device_id: String,
    client_id: String,
    stream_id: String,
    identity: Key,
    sealer: Option<FrameSealer>,
    opener: Option<FrameOpener>,
    verification_code: Option<String>,
    revealing: Option<Revealing>,
    /// hello 里声明的能力；None 时和旧版小程序一样不带这个字段。
    features: Option<Vec<&'static str>>,
}

impl Phone {
    fn new() -> Phone {
        Phone::on("phone-1", "c1", "s1")
    }

    fn on(device_id: &str, client_id: &str, stream_id: &str) -> Phone {
        Phone {
            device_id: device_id.into(),
            client_id: client_id.into(),
            stream_id: stream_id.into(),
            identity: random_secret().unwrap(),
            sealer: None,
            opener: None,
            verification_code: None,
            revealing: None,
            features: None,
        }
    }

    fn public_key(&self) -> String {
        encode_key(&public_key_of(&self.identity))
    }

    fn stored(&self) -> StoredDevice {
        StoredDevice {
            user_id: "u1".into(),
            device_id: self.device_id.clone(),
            device_name: "Test Phone".into(),
            public_key: self.public_key(),
            paired_at: 1,
            last_seen_at: 1,
        }
    }

    /// 发 hello，返回桌面端说的「已受信任」。
    fn hello(&mut self, h: &mut Harness) -> bool {
        let eph = random_secret().unwrap();
        let nonce = random_secret().unwrap();
        let commit = commitment(&public_key_of(&eph), &nonce);
        let before = h.messages().len();
        let mut hello = json!({
            "method": E2E_HELLO,
            "params": { "version": 1, "deviceId": self.device_id, "deviceName": "Test Phone", "clientStatic": self.public_key(), "commitment": encode_key(&commit) },
        });
        if let Some(features) = &self.features {
            hello["params"]["features"] = json!(features);
        }
        h.deliver_on(hello, &self.client_id, &self.stream_id);
        let reply = h.messages()[before].clone();
        assert_eq!(reply["method"], E2E_HELLO, "{reply}");
        let trusted = reply["params"]["deviceTrusted"].as_bool().unwrap();
        self.revealing = Some(Revealing {
            eph,
            nonce,
            commit,
            desktop: reply["params"].clone(),
        });
        trusted
    }

    fn reveal(&mut self, h: &mut Harness) {
        let revealing = self.revealing.take().unwrap();
        let reveal = json!({
            "method": E2E_REVEAL,
            "params": { "clientEph": encode_key(&public_key_of(&revealing.eph)), "nonce": encode_key(&revealing.nonce) },
        });
        h.deliver_on(reveal, &self.client_id, &self.stream_id);
        let desktop = &revealing.desktop;
        let keys = derive_client_session(
            &self.identity,
            &revealing.eph,
            &Transcript {
                device_id: self.device_id.clone(),
                device_name: "Test Phone".into(),
                client_static: public_key_of(&self.identity),
                commitment: revealing.commit,
                desktop_static: decode_key(desktop.get("desktopStatic")).unwrap(),
                desktop_eph: decode_key(desktop.get("desktopEph")).unwrap(),
                desktop_nonce: decode_key(desktop.get("nonce")).unwrap(),
                client_eph: public_key_of(&revealing.eph),
                client_nonce: revealing.nonce,
            },
        )
        .unwrap();
        self.sealer = Some(FrameSealer::new(
            &keys.client_to_desktop,
            Direction::ClientToDesktop,
        ));
        self.opener = Some(FrameOpener::new(
            &keys.desktop_to_client,
            Direction::DesktopToClient,
        ));
        self.verification_code = Some(keys.verification_code);
    }

    fn handshake(&mut self, h: &mut Harness) -> bool {
        let trusted = self.hello(h);
        self.reveal(h);
        trusted
    }

    fn encrypt(&mut self, message: Value) -> Value {
        let frame = self
            .sealer
            .as_mut()
            .unwrap()
            .seal(message.to_string().as_bytes())
            .unwrap();
        json!({ "method": E2E_MSG, "params": frame })
    }

    fn decrypt(&mut self, message: &Value) -> Value {
        assert_eq!(message["method"], E2E_MSG, "{message}");
        let plaintext = self
            .opener
            .as_mut()
            .unwrap()
            .open(&message["params"])
            .unwrap()
            .unwrap();
        serde_json::from_slice(&plaintext).unwrap()
    }
}

fn ready() -> Value {
    json!({ "method": "e2e/ready", "params": {} })
}

#[tokio::test]
async fn plaintext_initialize_is_rejected_without_opening_a_connection() {
    let mut h = harness(Vec::new());
    h.deliver(initialize());
    assert_eq!(h.messages(), [e2e_error("handshakeFailed")]);
    assert!(h.opened().is_empty());
}

#[tokio::test]
async fn a_new_phone_waits_for_local_approval_then_initialize_is_decrypted_and_replies_encrypted() {
    let mut h = harness(Vec::new());
    let mut phone = Phone::new();
    assert!(!phone.handshake(&mut h));
    let requests = h.pairing.pending_requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(
        (
            requests[0].device_id.as_str(),
            requests[0].device_name.as_str()
        ),
        ("phone-1", "Test Phone")
    );
    // 验证码不推给界面：用户照手机上的输入
    assert!(
        !serde_json::to_string(&requests[0])
            .unwrap()
            .contains(phone.verification_code.as_deref().unwrap())
    );

    h.respond(phone.verification_code.as_deref());
    tick().await;
    assert_eq!(phone.decrypt(&h.last()), ready());
    assert_eq!(h.pairing.trusted_devices().len(), 1);

    h.deliver(phone.encrypt(initialize()));
    let opened = h.opened();
    assert_eq!(opened.len(), 1);
    assert_eq!(
        h.desk.tracking.lock().unwrap().received[&opened[0]],
        [initialize()]
    );

    h.send(
        opened[0],
        json!({ "id": 1, "result": { "secret": "reply-body" } }),
    );
    let frame = h.last();
    assert!(!frame.to_string().contains("reply-body"));
    assert_eq!(
        phone.decrypt(&frame),
        json!({ "id": 1, "result": { "secret": "reply-body" } })
    );
}

#[tokio::test]
async fn business_frames_are_refused_while_approval_is_pending_and_the_request_is_cancelled() {
    let mut h = harness(Vec::new());
    let mut phone = Phone::new();
    phone.handshake(&mut h);
    h.deliver(phone.encrypt(initialize()));
    assert_eq!(h.last(), e2e_error("handshakeFailed"));
    // 流一关，确认框就不再算数
    assert!(h.pairing.pending_requests().is_empty());
    tick().await;
    assert_eq!(h.outcomes(), [PairingOutcome::Cancelled]);
    assert!(h.opened().is_empty());
}

#[tokio::test]
async fn a_paired_phone_reconnects_without_approval_and_is_disconnected_when_revoked() {
    let mut h = harness(Vec::new());
    let mut phone = Phone::new();
    phone.handshake(&mut h);
    h.respond(phone.verification_code.as_deref());
    tick().await;

    // 模拟重启：名单从存储读回，同一台手机再握手直接就绪
    let mut again = harness(h.host.persisted());
    assert!(phone.handshake(&mut again));
    assert_eq!(phone.decrypt(&again.last()), ready());
    assert!(again.pairing.pending_requests().is_empty());

    again.deliver(phone.encrypt(initialize()));
    let opened = again.opened();
    assert_eq!(opened.len(), 1);
    again.revoke("phone-1");
    assert_eq!(again.last(), e2e_error("deviceRevoked"));
    assert!(again.closed(opened[0]));
}

#[tokio::test]
async fn a_trusted_phone_awaiting_reveal_is_closed_when_revoked_instead_of_starting_a_new_pairing()
{
    let mut phone = Phone::new();
    let mut h = harness(vec![phone.stored()]);
    assert!(phone.hello(&mut h));
    h.revoke("phone-1");
    assert_eq!(h.last(), e2e_error("deviceRevoked"));

    // 已经在途的 reveal 也不能借 hello 时的信任重新进入配对或就绪
    phone.reveal(&mut h);
    tick().await;
    assert_eq!(h.last(), e2e_error("handshakeFailed"));
    assert!(h.pairing.pending_requests().is_empty());
    assert!(h.outcomes().is_empty());
    assert!(h.opened().is_empty());
}

#[tokio::test]
async fn a_phone_revoked_while_offline_is_told_it_was_removed_once_then_pairs_normally() {
    let mut phone = Phone::new();
    let mut h = harness(vec![phone.stored()]);
    h.revoke("phone-1");
    assert!(h.messages().is_empty());
    assert_eq!(h.host.revocations().len(), 1);

    // 下次连上来：告知已移除，不弹配对请求
    assert!(!phone.handshake(&mut h));
    tick().await;
    assert_eq!(h.last(), e2e_error("deviceRevoked"));
    assert!(h.pairing.pending_requests().is_empty());
    assert!(h.host.revocations().is_empty());

    // 记录是一次性的：用户再扫码连接时照常申请配对
    phone.handshake(&mut h);
    assert_eq!(h.pairing.pending_requests().len(), 1);
}

#[tokio::test]
async fn a_phone_connected_when_revoked_keeps_no_removal_record() {
    let mut phone = Phone::new();
    let mut h = harness(vec![phone.stored()]);
    phone.handshake(&mut h);
    h.deliver(phone.encrypt(initialize()));
    h.revoke("phone-1");
    assert_eq!(h.last(), e2e_error("deviceRevoked"));
    assert!(h.host.revocations().is_empty());

    phone.handshake(&mut h);
    assert_eq!(h.pairing.pending_requests().len(), 1);
}

#[tokio::test]
async fn trust_is_rechecked_at_reveal_even_if_the_stream_was_not_explicitly_disconnected() {
    let mut phone = Phone::new();
    let mut h = harness(vec![phone.stored()]);
    assert!(phone.hello(&mut h));
    h.pairing.revoke("phone-1", |_| false).unwrap();
    phone.reveal(&mut h);
    tick().await;
    assert_eq!(h.last(), e2e_error("deviceRevoked"));
    assert!(h.pairing.pending_requests().is_empty());
    assert!(h.outcomes().is_empty());
}

#[tokio::test]
async fn the_old_key_of_the_same_device_id_is_disconnected_only_after_the_replacement_is_saved() {
    let mut old = Phone::new();
    let mut h = harness(vec![old.stored()]);
    assert!(old.handshake(&mut h));
    h.deliver(old.encrypt(initialize()));
    let old_conn = h.opened()[0];

    let mut new = Phone::on("phone-1", "c2", "s2");
    assert!(!new.handshake(&mut h));
    // 落盘当中看一眼：旧连接还在，旧 key 仍受信任
    let observed = Arc::new(Mutex::new(Vec::new()));
    let seen = observed.clone();
    let tracking = h.desk.tracking.clone();
    let pairing = Arc::downgrade(&h.pairing);
    let old_key = old.public_key();
    h.host.during_save(move || {
        let closed = tracking.lock().unwrap().closed.contains(&old_conn);
        let trusted = pairing.upgrade().unwrap().is_trusted(&old_key);
        seen.lock().unwrap().push((closed, trusted));
    });
    h.respond(new.verification_code.as_deref());
    tick().await;

    assert_eq!(*observed.lock().unwrap(), [(false, true)]);
    assert!(h.closed(old_conn));
    assert!(!h.pairing.is_trusted(&old.public_key()));
    assert!(h.pairing.is_trusted(&new.public_key()));
    assert_eq!(new.decrypt(&h.last()), ready());
}

#[tokio::test]
async fn a_rejection_is_reported_and_the_phone_stays_untrusted() {
    let mut h = harness(Vec::new());
    Phone::new().handshake(&mut h);
    h.respond(None);
    tick().await;
    assert_eq!(h.last(), e2e_error("pairingRejected"));
    assert!(h.pairing.trusted_devices().is_empty());
}

#[tokio::test]
async fn a_wrong_code_ends_the_connection_and_only_phones_that_declare_it_hear_pairing_mismatch() {
    let mut h = harness(Vec::new());
    // 旧版小程序：收到它也认得、会提示重试并保留这台电脑的 handshakeFailed，而不是 pairingRejected
    Phone::new().handshake(&mut h);
    assert_eq!(h.respond(Some("------")), PairingAnswer::Mismatch);
    tick().await;
    assert_eq!(h.last(), e2e_error("handshakeFailed"));

    let mut phone = Phone::on("phone-2", "c2", "s2");
    phone.features = Some(vec!["pairingMismatch"]);
    phone.handshake(&mut h);
    assert_eq!(h.respond(Some("------")), PairingAnswer::Mismatch);
    tick().await;
    assert_eq!(h.last(), e2e_error("pairingMismatch"));
    assert_eq!(
        h.outcomes(),
        [PairingOutcome::Mismatch, PairingOutcome::Mismatch]
    );
    assert!(h.pairing.trusted_devices().is_empty());
}

#[tokio::test(start_paused = true)]
async fn an_expired_request_is_reported_and_the_phone_stays_untrusted() {
    let mut h = harness(Vec::new());
    Phone::new().handshake(&mut h);
    tokio::time::sleep(PAIRING_TTL + std::time::Duration::from_secs(1)).await;
    tick().await;
    assert_eq!(h.last(), e2e_error("pairingExpired"));
    assert_eq!(h.outcomes(), [PairingOutcome::Expired]);
    assert!(h.pairing.pending_requests().is_empty());
    assert!(h.pairing.trusted_devices().is_empty());
}

#[tokio::test]
async fn a_reveal_that_breaks_the_commitment_is_rejected_without_asking_the_user() {
    let mut h = harness(Vec::new());
    let nonce = random_secret().unwrap();
    let committed = public_key_of(&random_secret().unwrap());
    h.deliver(json!({
        "method": E2E_HELLO,
        "params": {
            "version": 1, "deviceId": "p", "deviceName": "P",
            "clientStatic": encode_key(&public_key_of(&random_secret().unwrap())),
            "commitment": encode_key(&commitment(&committed, &nonce)),
        },
    }));
    h.deliver(json!({
        "method": E2E_REVEAL,
        "params": { "clientEph": encode_key(&public_key_of(&random_secret().unwrap())), "nonce": encode_key(&nonce) },
    }));
    assert_eq!(h.last(), e2e_error("handshakeFailed"));
    assert!(h.pairing.pending_requests().is_empty());
}

#[tokio::test]
async fn more_than_three_pending_approvals_are_answered_busy() {
    let mut h = harness(Vec::new());
    // 请求要一直等着（丢掉等待即撤回）
    let _waiting: Vec<_> = (0..3)
        .map(|index| {
            h.pairing.request(
                candidate(&format!("k{index}"), &format!("d{index}")),
                CancellationToken::new(),
            )
        })
        .collect();
    Phone::new().handshake(&mut h);
    tick().await;
    assert_eq!(h.last(), e2e_error("pairingBusy"));
}

#[tokio::test]
async fn streams_still_handshaking_are_limited() {
    let mut h = harness(Vec::new());
    for index in 0..MAX_HANDSHAKING_STREAMS {
        assert!(!Phone::on("p", "c", &format!("s{index}")).hello(&mut h));
    }
    let mut extra = Phone::on("p", "c", "extra");
    let before = h.messages().len();
    h.deliver_on(
        json!({ "method": E2E_HELLO, "params": { "version": 1, "deviceId": "p", "deviceName": "", "clientStatic": extra.public_key(), "commitment": encode_key(&[0; 32]) } }),
        "c",
        "extra",
    );
    assert_eq!(h.messages()[before..], [e2e_error("pairingBusy")]);
    // 已在握手的流不受影响
    extra.stream_id = "s0".into();
    assert!(!extra.hello(&mut h));
}

#[tokio::test]
async fn a_new_hello_on_the_same_stream_tears_down_the_old_connection() {
    let mut phone = Phone::new();
    let mut h = harness(vec![phone.stored()]);
    phone.handshake(&mut h);
    h.deliver(phone.encrypt(initialize()));
    let first = h.opened()[0];
    assert!(phone.handshake(&mut h));
    assert!(h.closed(first));
    assert_eq!(phone.decrypt(&h.last()), ready());
    h.deliver(phone.encrypt(initialize()));
    assert_eq!(h.opened().len(), 2);
    assert!(!h.closed(h.opened()[1]));
}

#[tokio::test]
async fn duplicate_frames_are_dropped_and_sequence_gaps_are_rejected() {
    let mut phone = Phone::new();
    let mut h = harness(vec![phone.stored()]);
    phone.handshake(&mut h);
    let opening = phone.encrypt(initialize());
    h.deliver(opening.clone());
    let conn = h.opened()[0];
    let sent = h.messages().len();
    // 中转重发的同一帧（外层序号不同）丢掉，不报错、不断开
    h.deliver(opening);
    assert_eq!(h.messages().len(), sent);
    assert!(!h.closed(conn));
    assert_eq!(h.desk.tracking.lock().unwrap().received[&conn].len(), 1);

    let _skipped = phone.encrypt(json!({ "method": "initialized" }));
    h.deliver(phone.encrypt(json!({ "method": "initialized" })));
    assert_eq!(h.last(), e2e_error("handshakeFailed"));
    assert!(h.closed(conn));
}

#[tokio::test]
async fn a_frame_that_fails_to_decrypt_closes_the_stream() {
    let mut phone = Phone::new();
    let mut h = harness(vec![phone.stored()]);
    phone.handshake(&mut h);
    let mut frame = phone.encrypt(initialize());
    let mut ct = STANDARD
        .decode(frame["params"]["ct"].as_str().unwrap())
        .unwrap();
    ct[0] ^= 1;
    frame["params"]["ct"] = json!(STANDARD.encode(ct));
    h.deliver(frame);
    assert_eq!(h.last(), e2e_error("handshakeFailed"));
    assert!(h.opened().is_empty());
}

#[tokio::test]
async fn without_pairing_an_unpaired_phone_is_ready_until_pairing_is_required_again() {
    let mut h = harness(Vec::new());
    h.require_pairing(false);
    let mut phone = Phone::new();
    assert!(phone.handshake(&mut h));
    assert_eq!(phone.decrypt(&h.last()), ready());
    assert!(h.pairing.pending_requests().is_empty());
    h.deliver(phone.encrypt(initialize()));
    let opened = h.opened();
    assert_eq!(opened.len(), 1);
    tick().await;
    assert!(h.pairing.trusted_devices().is_empty());
    assert!(h.host.persisted().is_empty());

    // 改回要配对：告诉它握手失败（不是已移除，手机照常重连），重新握手时走配对
    h.require_pairing(true);
    assert_eq!(h.last(), e2e_error("handshakeFailed"));
    assert!(h.closed(opened[0]));
    assert!(!phone.handshake(&mut h));
    assert_eq!(h.pairing.pending_requests().len(), 1);
}

#[tokio::test]
async fn requiring_pairing_again_keeps_paired_phones_connected() {
    let mut phone = Phone::new();
    let mut h = harness(vec![phone.stored()]);
    h.require_pairing(false);
    phone.handshake(&mut h);
    h.deliver(phone.encrypt(initialize()));
    let opened = h.opened();
    h.require_pairing(true);
    assert!(!h.closed(opened[0]));
}

#[tokio::test]
async fn a_phone_trusted_only_because_pairing_was_off_pairs_when_it_is_required_before_reveal() {
    let mut h = harness(Vec::new());
    h.require_pairing(false);
    let mut phone = Phone::new();
    assert!(phone.hello(&mut h));
    h.require_pairing(true);
    phone.reveal(&mut h);
    tick().await;
    assert_eq!(h.pairing.pending_requests().len(), 1);
    assert!(h.opened().is_empty());
}

#[tokio::test]
async fn idle_sweep_and_unacked_overflow_notify_encrypted_peer_with_handshake_failed() {
    // 1. 加密模式下空闲清理会明确通知对端 handshakeFailed，而不是静默删流
    let mut phone = Phone::new();
    let mut h = harness(vec![phone.stored()]);
    assert!(phone.handshake(&mut h));
    h.deliver(phone.encrypt(initialize()));
    let conn = h.opened()[0];
    let events = h.desk.clients.lock().unwrap().sweep(CLIENT_IDLE_MS + 1);
    h.desk.apply(events);
    assert!(h.closed(conn));
    assert_eq!(h.last(), e2e_error("handshakeFailed"));

    // 2. 加密模式下未确认帧超限时同样先通知对端 handshakeFailed 再关流
    let mut phone2 = Phone::new();
    let mut h2 = harness(vec![phone2.stored()]);
    assert!(phone2.handshake(&mut h2));
    h2.deliver(phone2.encrypt(initialize()));
    let conn2 = h2.opened()[0];
    // 握手阶段已有 2 帧（e2e/hello + e2e/ready）在未确认队列中，连续发送直到超过 UNACKED_MAX
    for index in 0..=UNACKED_MAX {
        let Value::Object(msg) = json!({ "method": "tick", "params": { "index": index } }) else {
            unreachable!()
        };
        let events = h2.desk.clients.lock().unwrap().send(conn2, msg);
        h2.desk.apply(events);
        if h2.closed(conn2) {
            break;
        }
    }
    assert!(h2.closed(conn2));
    assert_eq!(h2.last(), e2e_error("handshakeFailed"));
}

#[tokio::test]
async fn reconnecting_same_device_on_a_new_stream_replaces_its_stale_connection() {
    let mut phone1 = Phone::on("phone-1", "c1", "s1");
    let mut other = Phone::on("phone-2", "c-other", "s-other");
    let mut h = harness(vec![phone1.stored(), other.stored()]);

    assert!(phone1.handshake(&mut h));
    h.deliver_on(phone1.encrypt(initialize()), "c1", "s1");
    assert!(other.handshake(&mut h));
    h.deliver_on(other.encrypt(initialize()), "c-other", "s-other");
    let opened = h.opened();
    assert_eq!(opened.len(), 2);
    let (conn_old, conn_other) = (opened[0], opened[1]);

    // 同一部手机（同一把长期私钥）经中转分配的新流重连：
    // 1) hello 阶段尚未证明私钥，不能提前踢掉旧连接；
    let mut phone1_reconnected = Phone {
        device_id: phone1.device_id.clone(),
        client_id: "c2".into(),
        stream_id: "s2".into(),
        identity: phone1.identity.clone(),
        sealer: None,
        opener: None,
        verification_code: None,
        revealing: None,
        features: None,
    };
    assert!(phone1_reconnected.hello(&mut h));
    assert!(!h.closed(conn_old));

    // 2) reveal 验证通过进入 Ready 后，立即清理该设备残留的旧流并通知 handshakeFailed（而非 deviceRevoked），
    //    同时另一台独立设备不受影响。
    phone1_reconnected.reveal(&mut h);
    assert!(h.closed(conn_old));
    assert!(!h.closed(conn_other));
    let old_client_errors: Vec<Value> = h
        .sent
        .lock()
        .unwrap()
        .iter()
        .filter(|env| env.client_id == "c1")
        .filter_map(|env| match &env.body {
            ServerBody::ServerMessage { message } => Some(Value::Object(message.clone())),
            _ => None,
        })
        .collect();
    assert_eq!(
        old_client_errors.last(),
        Some(&e2e_error("handshakeFailed"))
    );

    // 3) 新流正常 initialize，只保留 1 条该设备连接 + 1 条其它设备连接。
    h.deliver_on(phone1_reconnected.encrypt(initialize()), "c2", "s2");
    let conn_new = *h.opened().last().unwrap();
    assert_ne!(conn_new, conn_old);
    assert!(!h.closed(conn_new));
    assert_eq!(h.desk.clients.lock().unwrap().size(), 2);
}
