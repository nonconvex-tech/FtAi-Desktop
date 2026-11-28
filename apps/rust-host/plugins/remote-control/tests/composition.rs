//! 整个插件按宿主组合起来（账号、凭据、Agent 核心都是真的，FTAI 服务端是假的；「功能与插件」里这一行的开关是内存里的一份）：
//! 起来后读已配对的手机、建安装标识；跟随这一行的开关连接或断开，以前插件里的本机开关不再起作用（只给宿主定升级时的初值，
//! 见最后的用例）；与 0.12 共用的旧白名单结果原样留着。当控制端用的方法在插件起来以后仍能调。

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ftai_agent::remote::EngineConfig;
use ftai_ext::switch::{FEATURE_SWITCHES, FeatureSwitches, MemorySwitches};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_credentials_keyring::{CREDENTIALS, CredentialProvider, CredentialRef};
use ftai_plugin_ftai_account::FTAI_ACCOUNT;
use ftai_plugin_remote_control::pairing::StoredDevice;
use ftai_plugin_remote_control::relay::LinkStatus;
use ftai_plugin_remote_control::service::{DEVICES_DOMAIN, DOMAIN, Devices, Global};
use ftai_plugin_remote_control::switch::{PairingMode, in_use_before_upgrade};
use ftai_plugin_remote_control::{FTAI_REMOTE_CONTROL, NAME};
use ftai_remote::{REMOTE, Remote};
use ftai_storage::Domain;
use serde_json::{Value, json};

/// 假的账号服务与 FTAI 服务端（同一个地址）：令牌 `t1` 是用户 `u1`，白名单答允许，账号下登记着一台被控端 `s1`；
/// 记下每个请求的路径。
#[derive(Clone, Default)]
struct Server {
    paths: Arc<Mutex<Vec<String>>>,
}

async fn handle(State(server): State<Server>, request: Request) -> Response {
    let path = request.uri().path().to_owned();
    server.paths.lock().unwrap().push(path.clone());
    let signed_in = request
        .headers()
        .get("authorization")
        .is_some_and(|value| value == "Bearer t1");
    match path.as_str() {
        "/api/v1/user/current" if signed_in => axum::Json(json!({
            "code": 0,
            "data": { "id": "u1", "name": "u1", "email": "", "context": { "active_company_id": null } },
        }))
        .into_response(),
        "/api/v1/desktop/remote/servers" if signed_in => axum::Json(json!([{
            "server_id": "s1",
            "name": "box",
            "os": "linux",
            "online": true,
            "installation_id": "another-installation",
        }]))
        .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

impl Server {
    async fn start() -> (Server, String) {
        let server = Server::default();
        let router = Router::new().fallback(handle).with_state(server.clone());
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        (server, url)
    }

    /// 远程控制向服务端发过的请求。
    fn remote_requests(&self) -> Vec<String> {
        self.paths
            .lock()
            .unwrap()
            .iter()
            .filter(|path| path.starts_with("/api/v1/desktop/remote/"))
            .cloned()
            .collect()
    }
}

struct Fixture {
    _dir: tempfile::TempDir,
    root: std::path::PathBuf,
    app: App,
    server: Server,
    url: String,
    /// 宿主记着的开关，一开始关着。
    switches: Arc<MemorySwitches>,
}

/// 在数据目录里放一台属于 `u1` 的已配对手机（与 0.12 共用的格式）。
fn store_paired_device(root: &Path) {
    Domain::open(
        &ftai_storage::storages_dir(root),
        DEVICES_DOMAIN,
        Devices::default(),
    )
    .unwrap()
    .set_global(&Devices {
        devices: vec![StoredDevice {
            user_id: "u1".into(),
            device_id: "phone-1".into(),
            device_name: "Phone".into(),
            public_key: "key-1".into(),
            paired_at: 1,
            last_seen_at: 1,
        }],
        revoked: Vec::new(),
    })
    .unwrap();
}

/// 以前的版本存下的本机开关与配对方式（这一版只读出配对方式，升级时宿主另读开关）。
fn store_old_switch(root: &Path, global: Value) {
    let storages = ftai_storage::storages_dir(root);
    std::fs::create_dir_all(&storages).unwrap();
    std::fs::write(
        storages.join("ftai_remote_control_switch.json"),
        json!({
            "unit": { "name": "ftai_remote_control_switch", "version": 1 },
            "global": global,
            "tables": {},
        })
        .to_string(),
    )
    .unwrap();
}

impl Fixture {
    /// 数据目录里先放好与 0.12 共用格式的文件：一份旧的白名单结果（已不再读写），`paired` 时还有一台属于 `u1` 的已配对手机；
    /// 凭据里有 `u1` 的登录。
    async fn new(paired: bool) -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let storages = ftai_storage::storages_dir(&root);
        Domain::open(&storages, DOMAIN, Global::default())
            .unwrap()
            .set_global(&Global {
                enabled: true,
                access_user_id: "u0".into(),
                access_allowed: false,
            })
            .unwrap();
        if paired {
            store_paired_device(&root);
        }
        let (server, url) = Server::start().await;
        let app = App::new();
        app.context()
            .provide(REMOTE, Arc::new(Remote::default()))
            .unwrap();
        let switches = MemorySwitches::new(false);
        app.context()
            .provide(
                FEATURE_SWITCHES,
                switches.clone() as Arc<dyn FeatureSwitches>,
            )
            .unwrap();
        app.context()
            .provide(LLM, Arc::new(ModelRoutes::default()))
            .unwrap();
        let credentials: Arc<dyn CredentialProvider> = Arc::new(FileProvider::new(
            app.context().clone(),
            FileConfig {
                home: root.clone(),
                path: None,
            },
            Arc::new(|_| None),
        ));
        credentials
            .set(&CredentialRef::new("FTAI_USER_TOKEN").unwrap(), "t1")
            .await
            .unwrap();
        app.context().provide(CREDENTIALS, credentials).unwrap();
        Fixture {
            _dir: dir,
            root,
            app,
            server,
            url,
            switches,
        }
    }

    /// 照宿主入口组合远程控制与它依赖的插件；账号插件用凭据里的令牌恢复出 `u1`。
    async fn start(&self) {
        let (root, url) = (&self.root, &self.url);
        self.app
            .register(ftai_agent::remote::plugin(EngineConfig {
                data_home: root.clone(),
                agents_home: root.join("agents"),
                default_cwd: root.clone(),
                http: ftai_llm::http_client().unwrap(),
            }))
            .unwrap();
        self.app
            .register(ftai_agent::attachments::plugin())
            .unwrap();
        self.app.register(ftai_plugin_workspace::plugin()).unwrap();
        self.app.register(ftai_plugin_sessions::plugin()).unwrap();
        self.app.register(ftai_plugin_network::plugin()).unwrap();
        self.app
            .register(ftai_plugin_ftai_account::plugin())
            .unwrap();
        self.app
            .register(ftai_plugin_remote_control::plugin())
            .unwrap();
        let rows = [
            ("agent", Value::Null),
            ("attachments", json!({ "home": root })),
            ("workspace", json!({ "home": root })),
            ("sessions", json!({ "home": root })),
            (
                "network",
                json!({ "configPath": root.join("fetch-proxy.json") }),
            ),
            (
                "ftai-account",
                json!({ "home": root, "accountBaseUrl": url, "ftaiBaseUrl": url }),
            ),
            (
                "remote-control",
                json!({
                    "home": root,
                    "installationIdPath": root.join("ftai").join("installation_id"),
                    "appVersion": "1.2.3",
                }),
            ),
        ];
        self.app.compose(&rows).unwrap();
        for (name, _) in rows {
            assert_eq!(
                self.app.settled(name).await.unwrap(),
                PluginStatus::Active,
                "{name}"
            );
        }
        let account = self.app.context().get(FTAI_ACCOUNT).unwrap();
        account.restored().await;
        assert_eq!(account.current_user_id().as_deref(), Some("u1"));
    }

    fn stored_access(&self) -> (String, bool) {
        let global = Domain::open(
            &ftai_storage::storages_dir(&self.root),
            DOMAIN,
            Global::default(),
        )
        .unwrap()
        .global()
        .unwrap();
        (global.access_user_id, global.access_allowed)
    }
}

fn installation_id(root: &Path) -> Option<String> {
    std::fs::read_to_string(root.join("ftai").join("installation_id")).ok()
}

impl Fixture {
    /// 等到远程控制向服务端发过请求（登记；假服务端答 404，它照常重试）。
    async fn until_enrolling(&self) {
        self.until("contacting the server", || {
            !self.server.remote_requests().is_empty()
        })
        .await;
    }

    async fn until(&self, label: &str, done: impl Fn() -> bool) {
        for _ in 0..100 {
            if done() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("never became true: {label}");
    }
}

/// 以前的本机开关开着、这一行关着：不连服务端，配对方式照旧读出；别处（「功能与插件」页、命令行）打开这一行就连，关上就断开。
#[tokio::test]
async fn the_plugin_follows_the_row_switch_and_not_the_old_local_one() {
    let fixture = Fixture::new(true).await;
    store_old_switch(&fixture.root, json!({ "enabled": true, "pairing": "none" }));
    fixture.start().await;
    let service = fixture.app.context().get(FTAI_REMOTE_CONTROL).unwrap();
    let state = service.state();
    let trusted: Vec<String> = state
        .trusted_devices
        .into_iter()
        .map(|device| device.device_id)
        .collect();
    assert_eq!(trusted, ["phone-1"]);
    assert_eq!(
        (state.enabled, state.pairing),
        (false, PairingMode::NotRequired)
    );
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(fixture.server.remote_requests(), Vec::<String>::new());
    assert_eq!(fixture.stored_access(), ("u0".into(), false));
    assert!(installation_id(&fixture.root).is_some_and(|id| id.len() == 36));

    fixture.switches.set(NAME, true).unwrap();
    fixture.until_enrolling().await;
    assert!(service.state().enabled);

    fixture.switches.set(NAME, false).unwrap();
    fixture
        .until("disconnected", || {
            let state = service.state();
            !state.enabled && state.connection == LinkStatus::Disabled
        })
        .await;
    // 断开后不再重试登记
    let requests = fixture.server.remote_requests().len();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(fixture.server.remote_requests().len(), requests);
    fixture.app.shutdown();
}

/// `turnOn`（命令行的 `ftai remote-control on`）打开的就是这一行的开关。
#[tokio::test]
async fn turning_on_switches_the_row_on_and_connects() {
    let fixture = Fixture::new(false).await;
    fixture.start().await;
    let service = fixture.app.context().get(FTAI_REMOTE_CONTROL).unwrap();
    assert!(!service.state().enabled);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(fixture.server.remote_requests(), Vec::<String>::new());

    service.turn_on(PairingMode::NotRequired).unwrap();
    assert!(fixture.switches.get(NAME));
    fixture.until_enrolling().await;
    fixture.app.shutdown();
}

/// 宿主据此给这一行定升级时的初值：存过本机开关的照它，从没存过的看有没有配对设备，读不出按没开。
#[test]
fn whether_remote_control_was_in_use_before_the_upgrade() {
    let home = || tempfile::tempdir().unwrap();
    let fresh = home();
    assert!(!in_use_before_upgrade(fresh.path()));

    let paired = home();
    store_paired_device(paired.path());
    assert!(in_use_before_upgrade(paired.path()));

    let turned_off = home();
    store_paired_device(turned_off.path());
    store_old_switch(
        turned_off.path(),
        json!({ "enabled": false, "pairing": "required" }),
    );
    assert!(!in_use_before_upgrade(turned_off.path()));

    let turned_on = home();
    store_old_switch(
        turned_on.path(),
        json!({ "enabled": true, "pairing": "none" }),
    );
    assert!(in_use_before_upgrade(turned_on.path()));

    let broken = home();
    store_paired_device(broken.path());
    store_old_switch(broken.path(), json!({ "enabled": "yes" }));
    assert!(!in_use_before_upgrade(broken.path()));
}

/// 经宿主协议调一次方法，返回结果。
async fn call(remote: &Arc<Remote>, method: &str, params: Value) -> Value {
    let (to_host, mut incoming) = tokio::sync::mpsc::unbounded_channel::<String>();
    let (outgoing, mut from_host) = tokio::sync::mpsc::unbounded_channel();
    let lines = futures::stream::poll_fn(move |cx| incoming.poll_recv(cx));
    tokio::spawn(ftai_remote::serve_connection(
        remote.clone(),
        Box::pin(lines),
        outgoing,
    ));
    to_host
        .send(json!({ "id": 1, "method": method, "params": params }).to_string())
        .unwrap();
    let frame: Value = serde_json::from_str(&from_host.recv().await.unwrap()).unwrap();
    assert_eq!(frame.get("error"), None, "{method}");
    frame["result"].clone()
}

/// 方法只拿控制端的弱引用：控制端要由插件作用域持有，否则插件一起来它就释放了，方法只会答「服务已撤销」。
#[tokio::test]
async fn the_controller_methods_stay_callable_after_the_plugin_starts() {
    let fixture = Fixture::new(false).await;
    fixture.start().await;
    let remote = fixture.app.context().get(REMOTE).unwrap();
    let devices = call(&remote, "ftaiRemoteControl.devices", Value::Null).await;
    assert_eq!(
        devices,
        json!([{ "serverId": "s1", "name": "box", "os": "linux", "arch": "", "appVersion": null, "online": true, "lastOnlineAt": null, "current": false }])
    );
    fixture.app.shutdown();
}
