//! 控制端核对被控端的身份：没经用户确认的、换过长期公钥的都连不上，而且一条业务消息也收不到。被控端是冒充的：握手照协议走，
//! 信不信任、要不要验证码、什么时候就绪都由它自己说，这些话不能让控制端放行。

use std::sync::Arc;
use std::time::Duration;

use ftai_framework::App;
use ftai_plugin_credentials_keyring::{CredentialProvider, file::FileProvider};
use ftai_plugin_ftai_account::types::{
    DeviceEnrollment, DeviceEnrollmentStatus, DeviceSignInStart, FtaiConnection,
};
use ftai_plugin_remote_control::api::DesktopIdentity;
use ftai_plugin_remote_control::controller::{ConnectEvent, Controller, JoinTiming, Joining};
use ftai_plugin_remote_control::e2e::{
    Key, encode_key, finish_handshake, public_key_of, random_secret, start_handshake,
};
use ftai_plugin_remote_control::host_keys::HostKeys;
use ftai_plugin_remote_control::join::{JoinCode, Side, proof};
use ftai_plugin_remote_control::peer::{provider::PeerProvider, shares::PeerShares};
use ftai_plugin_remote_control::service::Account;
use ftai_remote::RemoteError;
use futures::future::BoxFuture;
use futures::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;

const SERVER: &str = "server-1";

struct User(String);

impl Account for User {
    fn connection(&self) -> Option<FtaiConnection> {
        Some(FtaiConnection {
            base_url: self.0.clone(),
            user_id: "alice".into(),
            headers: Vec::new(),
        })
    }
    fn restored(&self) -> BoxFuture<'_, ()> {
        unreachable!()
    }
    fn refresh_models(&self) -> BoxFuture<'_, ()> {
        unreachable!()
    }
    fn start_device_sign_in(
        &self,
        _: DeviceEnrollment,
    ) -> BoxFuture<'_, Result<DeviceSignInStart, RemoteError>> {
        unreachable!()
    }
    fn enroll_device(&self, _: String) -> BoxFuture<'_, Result<u64, RemoteError>> {
        Box::pin(async { Ok(600) })
    }
    fn device_enrollment(
        &self,
        _: String,
    ) -> BoxFuture<'_, Result<DeviceEnrollmentStatus, RemoteError>> {
        unreachable!()
    }
}

/// 中转另一头的机器：测试随时换它的长期私钥与它的说法。
struct Host {
    identity: Mutex<Key>,
    /// 说「已经信任你」（不出验证码）还是「要配对」（出验证码，但不等用户输入就自称就绪）。
    claims_trusted: Mutex<bool>,
    /// 用户在它上面运行过带添加码的命令：就绪时给得出证明。
    join: Mutex<Option<JoinCode>>,
    /// 就绪之后收到的业务方法。
    received: Mutex<Vec<String>>,
}

impl Host {
    fn public_key(&self) -> String {
        encode_key(&public_key_of(&self.identity.lock()))
    }

    fn change_key(&self) {
        *self.identity.lock() = random_secret().unwrap();
    }

    async fn serve(self: Arc<Self>, listener: TcpListener) {
        while let Ok((stream, _)) = listener.accept().await {
            let host = self.clone();
            tokio::spawn(async move { host.session(stream).await });
        }
    }

    /// 控制端中途断开时结束。
    async fn session(&self, stream: TcpStream) -> Option<()> {
        let (identity, trusted) = (*self.identity.lock(), *self.claims_trusted.lock());
        let mut socket = tokio_tungstenite::accept_async(stream).await.ok()?;
        let hello = read(socket.next().await?.ok()?)?;
        let (pending, reply) = start_handshake(&identity, &hello["params"], |_| trusted).ok()?;
        let reply = Value::Object(reply).to_string();
        socket.send(Message::Text(reply.into())).await.ok()?;
        let reveal = read(socket.next().await?.ok()?)?;
        let mut channel = finish_handshake(&identity, pending, &reveal["params"]).ok()?;
        let params = match &*self.join.lock() {
            Some(join) => {
                let proof = proof(&join.pairing_key(), &channel.binding, Side::Host);
                json!({ "joinProof": encode_key(&proof) })
            }
            None => json!({}),
        };
        let mut outgoing = Some(json!({ "method": "e2e/ready", "params": params }));
        loop {
            if let Some(message) = outgoing.take() {
                let frame = channel.sealer.seal(message.to_string().as_bytes()).ok()?;
                let text = json!({ "method": "e2e/msg", "params": frame }).to_string();
                socket.send(Message::Text(text.into())).await.ok()?;
            }
            let frame = read(socket.next().await?.ok()?)?;
            let plaintext = channel.opener.open(&frame["params"]).ok()??;
            let message: Value = serde_json::from_slice(&plaintext).ok()?;
            let method = message["method"].as_str()?.to_owned();
            if method == "host/open" {
                outgoing = Some(json!({ "id": message["id"], "result": { "methods": [] } }));
            }
            self.received.lock().push(method);
        }
    }
}

fn read(message: Message) -> Option<Value> {
    serde_json::from_str(message.to_text().ok()?).ok()
}

struct Desk {
    _app: App,
    _account: Arc<dyn Account>,
    _storage: tempfile::TempDir,
    controller: Arc<Controller>,
    host: Arc<Host>,
}

async fn desk(claims_trusted: bool) -> Desk {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let host = Arc::new(Host {
        identity: Mutex::new(random_secret().unwrap()),
        claims_trusted: Mutex::new(claims_trusted),
        join: Mutex::new(None),
        received: Mutex::default(),
    });
    tokio::spawn(host.clone().serve(listener));
    let app = App::new();
    let storage = tempfile::tempdir().unwrap();
    let account: Arc<dyn Account> = Arc::new(User(base));
    let credentials: Arc<dyn CredentialProvider> = Arc::new(FileProvider::plugin_space(
        app.context().clone(),
        storage.path(),
    ));
    let peer = PeerProvider::new(
        Arc::default(),
        PeerShares::open(storage.path()).unwrap(),
        Arc::downgrade(&account),
    );
    let controller = Controller::new(
        app.context().clone(),
        Arc::downgrade(&account),
        DesktopIdentity {
            installation_id: "desk".into(),
            name: "desk".into(),
            os: "macos".into(),
            arch: "aarch64".into(),
            app_version: "1.0.0".into(),
        },
        credentials,
        JoinTiming::default(),
        peer,
        HostKeys::open(storage.path()).unwrap(),
    )
    .unwrap();
    Desk {
        _app: app,
        _account: account,
        _storage: storage,
        controller,
        host,
    }
}

impl Desk {
    /// 连一次：有没有显示过验证码，以及就绪（`Ok`）还是以哪个错误结束。
    async fn connect(&self, joining: Option<Joining>) -> (bool, Result<(), RemoteError>) {
        let mut events = Box::pin(self.controller.connect(SERVER.into(), joining));
        let mut paired = false;
        loop {
            let event = tokio::time::timeout(Duration::from_secs(10), events.next());
            match event.await.unwrap().unwrap() {
                Ok(ConnectEvent::Pairing { .. }) => paired = true,
                Ok(ConnectEvent::Ready { .. }) => return (paired, Ok(())),
                Ok(_) => {}
                Err(failure) => return (paired, Err(failure)),
            }
        }
    }

    /// 连一次，应当以 `code` 停下：错误里带着对方这次出示的公钥，对方一条业务消息也没收到。
    async fn refused(&self, code: &str) -> String {
        let failure = self.connect(None).await.1.unwrap_err();
        assert_eq!(failure.code, format!("ftai-remote-control/{code}"));
        assert_eq!(*self.host.received.lock(), Vec::<String>::new());
        let details = failure.details.unwrap();
        let host_key = details["hostKey"].as_str().unwrap().to_owned();
        assert_eq!(host_key, self.host.public_key());
        host_key
    }
}

#[tokio::test]
async fn a_host_that_asks_for_no_code_is_reached_only_after_the_user_trusts_it() {
    let desk = desk(true).await;
    let host_key = desk.refused("identity-unverified").await;
    // 没确认就再连，还是停下
    desk.refused("identity-unverified").await;
    desk.controller.trust_host_key(SERVER, &host_key).unwrap();
    assert!(desk.connect(None).await.1.is_ok());
}

#[tokio::test]
async fn a_host_that_declares_itself_paired_is_not_taken_at_its_word() {
    let desk = desk(false).await;
    let (paired, result) = desk.connect(None).await;
    assert!(paired);
    assert_eq!(
        result.unwrap_err().code,
        "ftai-remote-control/identity-unconfirmed"
    );
    desk.refused("identity-unconfirmed").await;
}

#[tokio::test]
async fn a_trusted_device_with_another_key_is_refused_until_forgotten_and_confirmed_again() {
    let desk = desk(true).await;
    let host_key = desk.host.public_key();
    desk.controller.trust_host_key(SERVER, &host_key).unwrap();
    desk.host.change_key();
    desk.refused("identity-changed").await;
    // 说自己要配对也一样，连验证码都不出
    *desk.host.claims_trusted.lock() = false;
    assert!(!desk.connect(None).await.0);
    desk.refused("identity-changed").await;

    desk.controller.forget_host_key(SERVER).unwrap();
    let host_key = desk.refused("identity-unconfirmed").await;
    desk.controller.trust_host_key(SERVER, &host_key).unwrap();
    assert!(desk.connect(None).await.1.is_ok());
}

#[tokio::test]
async fn a_join_proof_replaces_the_confirmation_and_the_old_key_but_a_missing_proof_does_not() {
    let desk = desk(true).await;
    let old = encode_key(&public_key_of(&random_secret().unwrap()));
    desk.controller.trust_host_key(SERVER, &old).unwrap();
    let start = desk.controller.start_join().await.unwrap();
    let joining = || {
        Some(Joining {
            join_id: start.join_id.clone(),
            share_credential: false,
        })
    };
    assert_eq!(
        desk.connect(joining()).await.1.unwrap_err().code,
        "ftai-remote-control/identity-changed"
    );

    *desk.host.join.lock() = JoinCode::parse(&start.code);
    assert!(desk.connect(joining()).await.1.is_ok());
    // 证明过的公钥已经记下，之后不带添加码也认得
    assert!(desk.connect(None).await.1.is_ok());
}
