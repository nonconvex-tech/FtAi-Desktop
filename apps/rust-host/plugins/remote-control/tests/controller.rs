//! 桌面端当控制端：对一个本机的假 ft-ai-server（设备列表与控制端的 WebSocket，后者接到一台被控端的集线器上，加密与配对名单
//! 都是真的），列出设备；第一次连接要配对，验证码推给界面，被控端允许后就绪，经虚拟的宿主协议连接只调得到放开的方法；
//! 之后再连免配对；被控端拒绝、设备离线、没有被控端不要求配对时的各种结局；连接关掉后发帧报未连接。
//!
//! 用添加码接入（join.rs）：被控端换成插件真的那份身份与配对（`PhoneSecurity`），账号是替身。证明对上时不用输验证码、
//! Key 按约定交过去；证明不对、被控端没备着添加码、被控端出示不了证明时各自的结局；`watchJoin` 跟到新机器上线。

mod common;

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use common::Host;
use ftai_agent::interactions::{Answer, Outcome};
use ftai_framework::App;
use ftai_plugin_credentials_keyring::CredentialProvider;
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_ftai_account::types::{
    DeviceEnrollment, DeviceEnrollmentStatus, DeviceSignInStart, EnrolledDevice, FtaiConnection,
};
use ftai_plugin_remote_control::api::DesktopIdentity;
use ftai_plugin_remote_control::clients::StreamSecurity;
use ftai_plugin_remote_control::controller::{
    ConnectEvent, Controller, Device, HostMethod, JoinEvent, JoinStart, JoinTiming, Joining,
};
use ftai_plugin_remote_control::e2e::{Key, random_secret};
use ftai_plugin_remote_control::envelope::{ServerBody, ServerEnvelope, parse_client_envelope};
use ftai_plugin_remote_control::hub::Hub;
use ftai_plugin_remote_control::join::{Invitation, JoinCode, JoinKey, JoinStatus};
use ftai_plugin_remote_control::pairing::{PairingCandidate, PairingOutcome, PairingRegistry};
use ftai_plugin_remote_control::rpc::{
    Desktop, DesktopIndex, ModelChoice, PermissionMode, RemoteModels, RpcError, ThreadInfo,
    TurnInput, WatchSeed,
};
use ftai_plugin_remote_control::service::{Account, DOMAIN, Global, PhoneSecurity, Shared};
use ftai_plugin_remote_control::switch::PairingStore;
use ftai_plugin_remote_control::translate::Turn;
use ftai_remote::{REMOTE, Remote, RemoteError};
use futures::future::BoxFuture;
use futures::{FutureExt, SinkExt, Stream, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

/// 被控端的身份与配对，同 secure_clients.rs：已配对看真的名单；`required` 是它选的要不要配对。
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

    fn seen(&self, _public_key: &str) {}

    fn take_revocation(&self, _public_key: &str) -> bool {
        false
    }

    fn request_pairing(
        &self,
        candidate: PairingCandidate,
        cancel: CancellationToken,
    ) -> BoxFuture<'static, PairingOutcome> {
        Box::pin(self.pairing.request(candidate, cancel))
    }
}

/// 被控端的宿主一侧：只有宿主协议的方法表要用，手机的方法用不到。
struct Controlled {
    remote: Arc<Remote>,
}

impl Desktop for Controlled {
    fn app_version(&self) -> &str {
        "1.2.3"
    }

    async fn start_thread(
        &self,
        _: ModelChoice,
        _: Option<String>,
    ) -> Result<ThreadInfo, RpcError> {
        Err(RpcError::internal("unused"))
    }

    async fn resume_thread(&self, _: String, _: ModelChoice) -> Result<ThreadInfo, RpcError> {
        Err(RpcError::internal("unused"))
    }

    async fn read_turns(&self, _: String) -> Result<Vec<Turn>, RpcError> {
        Ok(Vec::new())
    }

    async fn start_turn(&self, _: String, _: TurnInput) -> Result<(), RpcError> {
        Ok(())
    }

    fn interrupt_turn(&self, _: &str) {}

    async fn desktop_index(&self) -> Result<DesktopIndex, RpcError> {
        Err(RpcError::internal("unused"))
    }

    async fn models(&self) -> Result<RemoteModels, RpcError> {
        Err(RpcError::internal("unused"))
    }

    fn update_permission_mode(&self, _: PermissionMode) {}

    async fn delete_session(&self, _: String) -> Result<(), RpcError> {
        Ok(())
    }

    fn watch_seed(&self, _: &str) -> Option<WatchSeed> {
        None
    }

    fn respond(&self, _: &str, _: Outcome) -> bool {
        false
    }

    fn answer(&self, _: &str, _: Option<Vec<Answer>>) -> bool {
        false
    }

    fn watched_changed(&self) {}

    fn spawn(&self, task: BoxFuture<'static, ()>) {
        tokio::spawn(task);
    }

    fn host_protocol(&self) -> Option<Arc<Remote>> {
        Some(self.remote.clone())
    }
}

/// 假中转的状态：被控端的集线器与它发出的帧。
#[derive(Clone)]
struct Relay {
    hub: Arc<Hub<Controlled>>,
    from_hub: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<ServerEnvelope>>>,
    seq: Arc<AtomicU64>,
}

/// 设备列表：被控端在线；这台机器自己的登记不在线。
async fn servers() -> Response {
    axum::Json(json!([
        { "server_id": "me", "name": "mac", "os": "macos", "online": false, "installation_id": "controller-installation" },
        { "server_id": "s1", "name": "server", "os": "linux", "online": true, "installation_id": "server-installation" },
    ]))
    .into_response()
}

async fn ws(
    upgrade: WebSocketUpgrade,
    Path(id): Path<String>,
    State(relay): State<Relay>,
) -> Response {
    if id != "s1" {
        // 同服务端：不在线时是一般错误（400）
        return StatusCode::BAD_REQUEST.into_response();
    }
    upgrade.on_upgrade(move |socket| bridge(socket, relay))
}

/// 一条控制端连接 = 被控端的一条流（同服务端的 client_handler）：控制端的消息包成信封交给集线器，集线器发出的帧拆出消息
/// 发回去并确认。
async fn bridge(socket: WebSocket, relay: Relay) {
    let (mut write, mut read) = socket.split();
    let mut from_hub = relay.from_hub.lock().await;
    loop {
        tokio::select! {
            message = read.next() => {
                let Some(Ok(Message::Text(text))) = message else {
                    break;
                };
                let message: Value = serde_json::from_str(&text).unwrap();
                let seq = relay.seq.fetch_add(1, Ordering::SeqCst) + 1;
                let envelope = json!({ "type": "client_message", "client_id": "rc-1", "stream_id": "rs-1", "seq_id": seq, "message": message });
                relay.hub.envelope(parse_client_envelope(&envelope.to_string()).unwrap());
            }
            Some(envelope) = from_hub.recv() => {
                if let ServerBody::ServerMessage { message } = &envelope.body {
                    if write.send(Message::Text(Value::Object(message.clone()).to_string().into())).await.is_err() {
                        break;
                    }
                }
                let ack = json!({ "type": "ack", "client_id": "rc-1", "stream_id": "rs-1", "seq_id": envelope.seq_id });
                relay.hub.envelope(parse_client_envelope(&ack.to_string()).unwrap());
            }
        }
    }
    let closed = json!({ "type": "client_closed", "client_id": "rc-1", "stream_id": "rs-1" });
    if let Some(envelope) = parse_client_envelope(&closed.to_string()) {
        relay.hub.envelope(envelope);
    }
}

/// 登录着的账号。两台机器共用这一个替身：桌面端一侧记下登记过的标识、按 `statuses` 依次回答登记的进展（答完之后一直是
/// 最后一个）、交出 `key`；新机器一侧记下存进来的 Key，`bad` 当作校验不过。`unreachable` 是开头几次问登记时连不上账号服务。
struct SignedIn {
    url: Mutex<String>,
    enrolled: Mutex<Vec<String>>,
    statuses: Mutex<VecDeque<DeviceEnrollmentStatus>>,
    unreachable: Mutex<u32>,
    key: Mutex<Option<String>>,
    stored: Mutex<Vec<String>>,
}

impl Account for SignedIn {
    fn connection(&self) -> Option<FtaiConnection> {
        Some(FtaiConnection {
            base_url: self.url.lock().unwrap().clone(),
            user_id: "u1".into(),
            headers: Vec::new(),
        })
    }

    fn restored(&self) -> BoxFuture<'_, ()> {
        async {}.boxed()
    }

    fn refresh_models(&self) -> BoxFuture<'_, ()> {
        async {}.boxed()
    }

    fn start_device_sign_in(
        &self,
        _: DeviceEnrollment,
    ) -> BoxFuture<'_, Result<DeviceSignInStart, RemoteError>> {
        async { Err(RemoteError::internal("unused")) }.boxed()
    }

    fn enroll_device(&self, enrollment: String) -> BoxFuture<'_, Result<u64, RemoteError>> {
        self.enrolled.lock().unwrap().push(enrollment);
        async { Ok(600) }.boxed()
    }

    fn device_enrollment(
        &self,
        _: String,
    ) -> BoxFuture<'_, Result<DeviceEnrollmentStatus, RemoteError>> {
        let mut unreachable = self.unreachable.lock().unwrap();
        if *unreachable > 0 {
            *unreachable -= 1;
            return async { Err(RemoteError::new("ftai-account/unreachable", "offline")) }.boxed();
        }
        drop(unreachable);
        let mut statuses = self.statuses.lock().unwrap();
        let status = match statuses.len() {
            0 => DeviceEnrollmentStatus::Waiting,
            1 => statuses[0].clone(),
            _ => statuses.pop_front().unwrap(),
        };
        async move { Ok(status) }.boxed()
    }

    fn prepare_join_payload(&self, share: bool) -> BoxFuture<'_, serde_json::Map<String, Value>> {
        let key = if share {
            self.key.lock().unwrap().clone()
        } else {
            None
        };
        async move {
            let mut map = serde_json::Map::new();
            if let Some(key) = key {
                map.insert("credential".into(), Value::String(key));
            }
            map
        }
        .boxed()
    }

    fn apply_join_payload(
        &self,
        params: Value,
    ) -> BoxFuture<'_, (serde_json::Map<String, Value>, JoinKey)> {
        async move {
            let outcome = match params.get("credential").and_then(Value::as_str) {
                None => JoinKey::None,
                Some("bad") => JoinKey::Rejected,
                Some(key) => {
                    self.stored.lock().unwrap().push(key.to_owned());
                    JoinKey::Stored
                }
            };
            let mut reply = serde_json::Map::new();
            reply.insert("credential".into(), serde_json::to_value(outcome).unwrap());
            (reply, outcome)
        }
        .boxed()
    }

    fn parse_join_result(&self, result: &Value) -> JoinKey {
        serde_json::from_value(result["credential"].clone()).unwrap_or(JoinKey::None)
    }
}

struct Harness {
    _dir: tempfile::TempDir,
    app: App,
    security: Arc<Security>,
    pairing: Arc<PairingRegistry>,
    hub: Arc<Hub<Controlled>>,
    credentials: Arc<dyn CredentialProvider>,
    account: Arc<SignedIn>,
    /// 被控端备着的添加码（`joining` 时集线器用的是插件真的那份身份与配对）。
    invitation: Arc<Invitation>,
    /// 假中转收到的控制端上行帧总数（用于验证空闲保活帧确实送到了被控端）。
    relay_seq: Arc<AtomicU64>,
}

impl Harness {
    async fn new() -> Harness {
        Harness::build(false).await
    }

    /// 被控端用插件真的那份身份与配对，认添加码。
    async fn joining() -> Harness {
        Harness::build(true).await
    }

    async fn build(joining: bool) -> Harness {
        let dir = tempfile::tempdir().unwrap();
        let app = App::new();
        // 被控端放开 chat.echo，不放开 files.read
        let remote = Arc::new(Remote::default());
        app.context().provide(REMOTE, remote.clone()).unwrap();
        remote
            .call(app.context(), "chat.echo", |text: String| async move {
                Ok::<_, RemoteError>(text)
            })
            .unwrap();
        remote
            .call(app.context(), "files.read", |(): ()| async {
                Ok::<_, RemoteError>("secret")
            })
            .unwrap();
        remote.open_to_controllers(&["chat.echo"]).unwrap();
        let pairing = PairingRegistry::new(Host::new("u1", Vec::new()), Vec::new(), Vec::new());
        let security = Arc::new(Security {
            identity: random_secret().unwrap(),
            pairing: pairing.clone(),
            required: AtomicBool::new(true),
        });
        let credentials: Arc<dyn CredentialProvider> = Arc::new(FileProvider::new(
            app.context().clone(),
            FileConfig {
                home: dir.path().to_path_buf(),
                path: None,
            },
            Arc::new(|_| None),
        ));
        let account = Arc::new(SignedIn {
            url: Mutex::default(),
            enrolled: Mutex::default(),
            statuses: Mutex::default(),
            unreachable: Mutex::default(),
            key: Mutex::new(Some("the-key".into())),
            stored: Mutex::default(),
        });
        let invitation = Arc::new(Invitation::default());
        let stream_security: Arc<dyn StreamSecurity> = if joining {
            let storages = ftai_storage::storages_dir(dir.path());
            let shared = Shared::new(
                ftai_storage::Domain::open(&storages, DOMAIN, Global::default()).unwrap(),
                PairingStore::open(&storages).unwrap(),
            );
            let weak: Weak<SignedIn> = Arc::downgrade(&account);
            Arc::new(
                PhoneSecurity::load(
                    app.context().clone(),
                    credentials.clone(),
                    pairing.clone(),
                    shared,
                    weak,
                    invitation.clone(),
                )
                .await
                .unwrap(),
            )
        } else {
            security.clone()
        };
        let (to_relay, from_hub) = mpsc::unbounded_channel();
        let hub = Hub::new(
            Arc::new(Controlled { remote }),
            Some(stream_security),
            move |envelope| {
                let _ = to_relay.send(envelope.clone());
            },
        );
        let relay_seq = Arc::new(AtomicU64::new(0));
        let relay = Relay {
            hub: hub.clone(),
            from_hub: Arc::new(tokio::sync::Mutex::new(from_hub)),
            seq: relay_seq.clone(),
        };
        let router = Router::new()
            .route("/api/v1/desktop/remote/servers", get(servers))
            .route("/api/v1/desktop/remote/servers/{id}/ws", get(ws))
            .with_state(relay);
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        *account.url.lock().unwrap() = url;
        Harness {
            _dir: dir,
            app,
            security,
            pairing,
            hub,
            credentials,
            account,
            invitation,
            relay_seq,
        }
    }

    /// 一个控制端；同一份凭据，所以长期私钥沿用。
    fn controller(&self) -> Arc<Controller> {
        let account: Weak<SignedIn> = Arc::downgrade(&self.account);
        Controller::new(
            self.app.context().clone(),
            account,
            DesktopIdentity {
                installation_id: "controller-installation".into(),
                name: "mac".into(),
                os: "macos".into(),
                arch: "aarch64".into(),
                app_version: "1.2.3".into(),
            },
            self.credentials.clone(),
            // 添加流程的时间调短
            JoinTiming {
                poll: Duration::from_millis(10),
                online_timeout: Duration::from_millis(300),
                reply_grace: Duration::from_millis(300),
            },
        )
        .unwrap()
    }

    /// 被控端本机答复配对：等请求到了，输入验证码（None 是拒绝）。
    async fn answer_pairing(&self, code: Option<&str>) {
        let request = until(|| self.pairing.pending_requests().into_iter().next()).await;
        let hub = self.hub.clone();
        self.pairing
            .respond(&request.request_id, code, |public_key| {
                hub.disconnect_device(public_key)
            })
            .unwrap();
    }
}

async fn until<T>(mut found: impl FnMut() -> Option<T>) -> T {
    for _ in 0..500 {
        if let Some(value) = found() {
            return value;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out");
}

async fn next<S: Stream<Item = Result<ConnectEvent, RemoteError>> + Unpin>(
    events: &mut S,
) -> Result<ConnectEvent, RemoteError> {
    tokio::time::timeout(Duration::from_secs(5), events.next())
        .await
        .expect("an event")
        .expect("the stream ended")
}

fn ready(event: Result<ConnectEvent, RemoteError>) -> (u64, Vec<HostMethod>) {
    match event {
        Ok(ConnectEvent::Ready {
            connection,
            methods,
            ..
        }) => (connection, methods),
        other => panic!("expected ready, got {other:?}"),
    }
}

async fn frame<S: Stream<Item = Result<ConnectEvent, RemoteError>> + Unpin>(
    events: &mut S,
) -> Value {
    match next(events).await {
        Ok(ConnectEvent::Frame { frame }) => frame,
        other => panic!("expected a frame, got {other:?}"),
    }
}

#[tokio::test]
async fn the_devices_of_the_account_are_listed_online_first_with_this_machine_marked() {
    let h = Harness::new().await;
    let devices = h.controller().devices().await.unwrap();
    let names: Vec<(&str, bool, bool)> = devices
        .iter()
        .map(
            |Device {
                 name,
                 online,
                 current,
                 ..
             }| (name.as_str(), *online, *current),
        )
        .collect();
    assert_eq!(names, [("server", true, false), ("mac", false, true)]);
}

#[tokio::test]
async fn the_first_connection_pairs_then_reaches_only_the_opened_methods_and_later_ones_skip_pairing()
 {
    let h = Harness::new().await;
    let controller = h.controller();
    let mut events = Box::pin(controller.connect("s1".into(), None));
    let Ok(ConnectEvent::Pairing { code }) = next(&mut events).await else {
        panic!("expected a pairing code");
    };
    assert_eq!(code.len(), 6);
    // 被控端的确认框里是控制端的主机名
    let request = until(|| h.pairing.pending_requests().into_iter().next()).await;
    assert_eq!(request.device_name, "mac");
    h.answer_pairing(Some(&code)).await;
    let (connection, methods) = ready(next(&mut events).await);
    assert_eq!(
        methods,
        [HostMethod {
            name: "chat.echo".into(),
            stream: false
        }]
    );

    controller
        .send(
            connection,
            json!({ "id": 1, "method": "chat.echo", "params": "hi" }),
        )
        .unwrap();
    assert_eq!(frame(&mut events).await, json!({ "id": 1, "result": "hi" }));
    controller
        .send(connection, json!({ "id": 2, "method": "files.read" }))
        .unwrap();
    assert_eq!(frame(&mut events).await["error"]["code"], "unknown_method");

    // 丢掉流就断开，之后发帧报未连接
    drop(events);
    let closed = until(|| controller.send(connection, json!({ "id": 3 })).err()).await;
    assert_eq!(closed.code, "ftai-remote-control/not-connected");

    // 新的控制端实例沿用凭据里的长期私钥：已配对，直接就绪
    let mut again = Box::pin(h.controller().connect("s1".into(), None));
    ready(next(&mut again).await);
}

#[tokio::test]
async fn a_rejected_pairing_ends_the_connection_with_its_reason() {
    let h = Harness::new().await;
    let mut events = Box::pin(h.controller().connect("s1".into(), None));
    assert!(matches!(
        next(&mut events).await,
        Ok(ConnectEvent::Pairing { .. })
    ));
    h.answer_pairing(None).await;
    let failure = next(&mut events).await.unwrap_err();
    assert_eq!(failure.code, "ftai-remote-control/pairing-rejected");
}

#[tokio::test]
async fn without_pairing_on_the_device_the_connection_is_ready_at_once() {
    let h = Harness::new().await;
    h.security.required.store(false, Ordering::SeqCst);
    let mut events = Box::pin(h.controller().connect("s1".into(), None));
    ready(next(&mut events).await);
    assert!(h.pairing.pending_requests().is_empty());
}

#[tokio::test]
async fn an_offline_device_is_reported() {
    let h = Harness::new().await;
    let mut events = Box::pin(h.controller().connect("offline".into(), None));
    let failure = next(&mut events).await.unwrap_err();
    assert_eq!(failure.code, "ftai-remote-control/device-offline");
}

/// 带着添加码连上去，等到就绪与 Key 的去向（两者谁先到不一定）；期间不该有别的事件（配对验证码）。
async fn joined<S: Stream<Item = Result<ConnectEvent, RemoteError>> + Unpin>(
    events: &mut S,
) -> JoinKey {
    let (mut key, mut is_ready) = (None, false);
    while key.is_none() || !is_ready {
        match next(events).await {
            Ok(ConnectEvent::Joined { credential }) => key = Some(credential),
            Ok(ConnectEvent::Ready { .. }) => is_ready = true,
            other => panic!("expected joined or ready, got {other:?}"),
        }
    }
    key.unwrap()
}

const SHARE: bool = true;

fn joining(start: &JoinStart, share_credential: bool) -> Option<Joining> {
    Some(Joining {
        join_id: start.join_id.clone(),
        share_credential,
    })
}

fn join_state(h: &Harness) -> (JoinStatus, JoinKey) {
    let state = h.invitation.state().unwrap();
    (state.status, state.credential)
}

#[tokio::test]
async fn a_join_code_pairs_without_typing_and_hands_over_the_key() {
    let h = Harness::joining().await;
    let controller = h.controller();
    let start = controller.start_join().await.unwrap();
    let code = JoinCode::parse(&start.code).unwrap();
    // 交给账号服务的只是登记标识，不是添加码本身
    assert_eq!(*h.account.enrolled.lock().unwrap(), [code.enrollment()]);
    assert_eq!(start.expires_in, 600);

    h.invitation.arm(code.pairing_key());
    let mut events = Box::pin(controller.connect("s1".into(), joining(&start, SHARE)));
    assert_eq!(joined(&mut events).await, JoinKey::Stored);
    assert_eq!(*h.account.stored.lock().unwrap(), ["the-key"]);
    assert_eq!(h.pairing.trusted_devices().len(), 1);
    assert!(h.pairing.pending_requests().is_empty());
    assert_eq!(join_state(&h), (JoinStatus::Paired, JoinKey::Stored));

    // 添加码用掉了：再带着它连只是一次普通连接（已配对，直接就绪），Key 不再交一次
    drop(events);
    let mut again = Box::pin(controller.connect("s1".into(), joining(&start, SHARE)));
    ready(next(&mut again).await);
    assert_eq!(h.account.stored.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_join_without_sharing_or_with_a_rejected_key_still_pairs() {
    let h = Harness::joining().await;
    let controller = h.controller();
    let start = controller.start_join().await.unwrap();
    h.invitation
        .arm(JoinCode::parse(&start.code).unwrap().pairing_key());
    let mut events = Box::pin(controller.connect("s1".into(), joining(&start, !SHARE)));
    assert_eq!(joined(&mut events).await, JoinKey::None);
    assert!(h.account.stored.lock().unwrap().is_empty());
    assert_eq!(join_state(&h), (JoinStatus::Paired, JoinKey::None));
    drop(events);

    // 再添加一次（同一台控制端），这次共享的 Key 校验不过：配对照样成立，Key 没存
    *h.account.key.lock().unwrap() = Some("bad".into());
    let start = controller.start_join().await.unwrap();
    h.invitation
        .arm(JoinCode::parse(&start.code).unwrap().pairing_key());
    let mut events = Box::pin(controller.connect("s1".into(), joining(&start, SHARE)));
    assert_eq!(joined(&mut events).await, JoinKey::Rejected);
    assert!(h.account.stored.lock().unwrap().is_empty());
    assert_eq!(join_state(&h), (JoinStatus::Paired, JoinKey::Rejected));
    assert_eq!(h.pairing.trusted_devices().len(), 1);
}

#[tokio::test]
async fn a_proof_from_another_join_code_ends_the_connection_and_voids_the_invitation() {
    let h = Harness::joining().await;
    let controller = h.controller();
    let start = controller.start_join().await.unwrap();
    // 被控端备着的是另一个添加码
    h.invitation
        .arm(JoinCode::generate().unwrap().pairing_key());
    let mut events = Box::pin(controller.connect("s1".into(), joining(&start, SHARE)));
    let failure = next(&mut events).await.unwrap_err();
    assert_eq!(failure.code, "ftai-remote-control/pairing-mismatch");
    assert_eq!(join_state(&h), (JoinStatus::Failed, JoinKey::None));
    assert!(h.pairing.trusted_devices().is_empty());
    assert!(h.account.stored.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_device_without_an_invitation_falls_back_to_the_pairing_code() {
    let h = Harness::joining().await;
    let controller = h.controller();
    let start = controller.start_join().await.unwrap();
    let mut events = Box::pin(controller.connect("s1".into(), joining(&start, SHARE)));
    // 被控端没备着添加码：证明不看，等一会儿后照常把验证码交给界面
    let Ok(ConnectEvent::Pairing { code }) = next(&mut events).await else {
        panic!("expected a pairing code");
    };
    h.answer_pairing(Some(&code)).await;
    ready(next(&mut events).await);
    // 它没出示证明，Key 不交
    assert!(
        tokio::time::timeout(Duration::from_millis(200), events.next())
            .await
            .is_err()
    );
    assert!(h.account.stored.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_device_that_cannot_prove_the_join_code_gets_no_key() {
    // 这台被控端不认添加码、也不要求配对：直接就绪，但拿不出证明
    let h = Harness::new().await;
    h.security.required.store(false, Ordering::SeqCst);
    let controller = h.controller();
    let start = controller.start_join().await.unwrap();
    let mut events = Box::pin(controller.connect("s1".into(), joining(&start, SHARE)));
    ready(next(&mut events).await);
    assert!(
        tokio::time::timeout(Duration::from_millis(200), events.next())
            .await
            .is_err()
    );
    assert!(h.account.stored.lock().unwrap().is_empty());
}

fn enrolled_device(device_id: &str) -> EnrolledDevice {
    EnrolledDevice {
        client_name: "FtAi".into(),
        device_name: "build-server-01".into(),
        device_id: device_id.into(),
        ip: Some("198.51.100.9".into()),
        created_at: None,
    }
}

async fn join_events(
    h: &Harness,
    statuses: Vec<DeviceEnrollmentStatus>,
) -> Vec<Result<JoinEvent, String>> {
    *h.account.statuses.lock().unwrap() = statuses.into();
    let controller = h.controller();
    let start = controller.start_join().await.unwrap();
    tokio::time::timeout(
        Duration::from_secs(5),
        controller
            .watch_join(start.join_id)
            .map(|event| event.map_err(|failure| failure.code))
            .collect(),
    )
    .await
    .expect("the join ends")
}

#[tokio::test]
async fn a_join_is_followed_until_the_new_device_is_online() {
    let h = Harness::new().await;
    let pending = DeviceEnrollmentStatus::Pending {
        device: enrolled_device("server-installation"),
        verification_uri: "https://account.example/verify/device?request=r1".into(),
    };
    let events = join_events(
        &h,
        vec![
            DeviceEnrollmentStatus::Waiting,
            DeviceEnrollmentStatus::Waiting,
            pending.clone(),
            pending,
            DeviceEnrollmentStatus::Approved {
                device: enrolled_device("server-installation"),
            },
        ],
    )
    .await;
    assert_eq!(
        events,
        [
            Ok(JoinEvent::Waiting),
            Ok(JoinEvent::Pending {
                device_name: "build-server-01".into(),
                ip: Some("198.51.100.9".into()),
                verification_uri: "https://account.example/verify/device?request=r1".into(),
            }),
            Ok(JoinEvent::Approved),
            // 设备列表里安装标识对得上、在线的那台
            Ok(JoinEvent::Online {
                server_id: "s1".into()
            }),
        ]
    );
}

#[tokio::test]
async fn an_unreachable_account_service_is_reported_and_cleared_by_the_next_answer() {
    let h = Harness::new().await;
    *h.account.unreachable.lock().unwrap() = 2;
    let events = join_events(
        &h,
        vec![
            DeviceEnrollmentStatus::Waiting,
            DeviceEnrollmentStatus::Denied,
        ],
    )
    .await;
    // 连不上只说一次；问到之后推下一步，界面据此撤掉提示
    assert_eq!(
        events,
        [
            Ok(JoinEvent::Unreachable),
            Ok(JoinEvent::Waiting),
            Ok(JoinEvent::Denied)
        ]
    );
}

#[tokio::test]
async fn a_join_that_is_denied_expires_or_never_comes_online_ends_with_that() {
    let h = Harness::new().await;
    assert_eq!(
        join_events(&h, vec![DeviceEnrollmentStatus::Denied]).await,
        [Ok(JoinEvent::Denied)]
    );
    assert_eq!(
        join_events(&h, vec![DeviceEnrollmentStatus::Expired]).await,
        [Ok(JoinEvent::Expired)]
    );
    // 登录确认了，但设备列表里一直没有它
    let approved = DeviceEnrollmentStatus::Approved {
        device: enrolled_device("nowhere"),
    };
    assert_eq!(
        join_events(&h, vec![approved]).await,
        [
            Ok(JoinEvent::Approved),
            Err("ftai-remote-control/device-offline".into())
        ]
    );
    // 不认识的添加（被新的顶掉、已用掉）按过期
    let stale: Vec<_> = h
        .controller()
        .watch_join("gone".into())
        .map(|event| event.map_err(|failure| failure.code))
        .collect()
        .await;
    assert_eq!(stale, [Ok(JoinEvent::Expired)]);
}

#[tokio::test]
async fn ready_exposes_host_info_and_disconnect_connection_keeps_pairing_trust() {
    let h = Harness::new().await;
    let controller = h.controller();
    let mut events = Box::pin(controller.connect("s1".into(), None));
    let Ok(ConnectEvent::Pairing { code }) = next(&mut events).await else {
        panic!("expected a pairing code");
    };
    let _ = until(|| h.pairing.pending_requests().into_iter().next()).await;
    h.answer_pairing(Some(&code)).await;
    let Ok(ConnectEvent::Ready { host_info, .. }) = next(&mut events).await else {
        panic!("expected ready");
    };
    // Controlled 替身未覆写 host_info 时，控制端从 userAgent("FtAi Desktop/1.2.3") 兜底解析出版本号
    assert_eq!(
        host_info.as_ref().map(|info| info.app_version.as_str()),
        Some("1.2.3")
    );

    // 被控端能列出这条活跃连接，带设备名、客户端信息与已信任状态
    let active = until(|| {
        let list = h.hub.active_connections(|pk| h.pairing.is_trusted(pk));
        list.into_iter()
            .find(|item| item.client_name.as_deref() == Some("FtAi Desktop"))
    })
    .await;
    assert_eq!(active.device_name, "mac");
    assert!(active.trusted);

    // 主动断开本次连接：流立即报错结束，但不撤销永久信任
    assert!(h.hub.disconnect_connection(active.connection_id));
    let ended = next(&mut events).await;
    assert!(ended.is_err(), "expected stream to end after disconnect");
    assert!(
        h.hub
            .active_connections(|pk| h.pairing.is_trusted(pk))
            .is_empty()
    );

    // 随后重新连接时免配对直接就绪
    let mut again = Box::pin(controller.connect("s1".into(), None));
    let _ = ready(next(&mut again).await);
}

#[tokio::test]
async fn burst_stream_exceeding_unacked_max_is_backpressured_instead_of_dropping_the_connection() {
    let h = Harness::new().await;
    h.security.required.store(false, Ordering::SeqCst);
    // 注册一个一次性推送超过 UNACKED_MAX（1024）条帧的流式方法，复现长会话 session.follow(afterSeq: -1) 场景
    let total: usize = 1300;
    let remote = h.app.context().get(REMOTE).unwrap();
    remote
        .stream(h.app.context(), "chat.burst", move |(): ()| {
            futures::stream::iter((0..total).map(|index| Ok::<_, RemoteError>(json!(index))))
        })
        .unwrap();
    remote.open_to_controllers(&["chat.burst"]).unwrap();

    let controller = h.controller();
    let mut events = Box::pin(controller.connect("s1".into(), None));
    let (conn, _) = ready(next(&mut events).await);

    controller
        .send(
            conn,
            json!({ "id": 1, "method": "chat.burst", "params": null }),
        )
        .unwrap();
    let mut received = 0usize;
    loop {
        match next(&mut events).await {
            Ok(ConnectEvent::Frame { frame }) if frame["id"] == 1 => {
                if frame.get("item").is_some() {
                    assert_eq!(frame["item"], json!(received));
                    received += 1;
                } else {
                    assert_eq!(frame["result"], Value::Null);
                    break;
                }
            }
            other => panic!("unexpected event during burst stream: {other:?}"),
        }
    }
    assert_eq!(received, total);

    // 突发流结束后通道仍然完好，后续请求照常返回
    controller
        .send(
            conn,
            json!({ "id": 2, "method": "chat.echo", "params": "still-alive" }),
        )
        .unwrap();
    assert_eq!(
        next(&mut events).await.unwrap(),
        ConnectEvent::Frame {
            frame: json!({ "id": 2, "result": "still-alive" }),
        }
    );
}

#[tokio::test]
async fn idle_controller_sends_keepalive_without_updating_last_active_at() {
    let h = Harness::new().await;
    h.security.required.store(false, Ordering::SeqCst);
    let controller = h.controller();
    controller.set_keepalive(Duration::from_millis(40));

    let mut events = Box::pin(controller.connect("s1".into(), None));
    let (conn, _) = ready(next(&mut events).await);

    let initial = until(|| {
        h.hub
            .active_connections(|pk| h.pairing.is_trusted(pk))
            .into_iter()
            .find(|item| item.client_name.as_deref() == Some("FtAi Desktop"))
    })
    .await;

    let seq_before = h.relay_seq.load(Ordering::SeqCst);
    // 空闲等待超过数个 keepalive 周期：保活帧确实经中转送达被控端刷新 active_at，但界面用的 last_active_at 不被篡改
    until(|| {
        let now_seq = h.relay_seq.load(Ordering::SeqCst);
        (now_seq >= seq_before + 2).then_some(now_seq)
    })
    .await;
    let after_idle = h
        .hub
        .active_connections(|pk| h.pairing.is_trusted(pk))
        .into_iter()
        .find(|item| item.connection_id == initial.connection_id)
        .expect("connection should remain active across keepalive cycles");
    assert_eq!(after_idle.last_active_at, initial.last_active_at);

    // 随后发真实业务请求，仍可正常应答
    controller
        .send(
            conn,
            json!({ "id": 1, "method": "chat.echo", "params": "after-idle" }),
        )
        .unwrap();
    assert_eq!(
        next(&mut events).await.unwrap(),
        ConnectEvent::Frame {
            frame: json!({ "id": 1, "result": "after-idle" }),
        }
    );
}
