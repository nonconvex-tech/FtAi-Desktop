//! 账号服务的行为（0.12 的单测没有覆盖服务本身，这里按它的实现补上）：启动恢复登录、模型路由随身份上下、浏览器登录、退出，
//! 以及登录者与登录主体变化的通知。

mod common;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use common::{Reply, Server};
use ftai_ext::ModelRef;
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_credentials_keyring::{CREDENTIALS, CredentialProvider, CredentialRef};
use ftai_plugin_ftai_account::types::{DeviceEnrollment, DeviceEnrollmentStatus, SignInPhase};
use ftai_plugin_ftai_account::{
    FTAI_ACCOUNT, FtaiAccount, FtaiUserChange, SubjectChanged, UserChanged, UserChanging,
};
use ftai_remote::{REMOTE, Remote};
use serde_json::{Value, json};

fn reference(name: &str) -> CredentialRef {
    CredentialRef::new(name).unwrap()
}

/// 假的账号服务与 FTAI 服务端（同一个地址，按路径区分）：`users` 是令牌 → 用户，`internal` 的用户在公司 0。
fn handler(
    users: Arc<Mutex<Vec<(&'static str, &'static str, bool)>>>,
) -> impl Fn(&common::Request) -> Reply + Send + Sync {
    move |request| {
        let token = request
            .headers
            .get("authorization")
            .and_then(|value| value.strip_prefix("Bearer "))
            .unwrap_or_default()
            .to_owned();
        let user = users
            .lock()
            .unwrap()
            .iter()
            .find(|(known, _, _)| *known == token)
            .copied();
        match request.target.as_str() {
            "/api/v1/user/current" | "/api/v1/user/switch" => match user {
                Some((_, id, internal)) => Reply::json(
                    200,
                    json!({ "code": 0, "data": { "id": id, "name": id, "email": "", "context": { "active_company_id": if internal { json!("0") } else { Value::Null } } } }),
                ),
                None => Reply::text(401, ""),
            },
            "/api/v1/user/logout" => Reply::json(200, json!({ "code": 0, "data": null })),
            "/api/v1/llm/models" => match user {
                Some(_) => Reply::json(
                    200,
                    json!({ "data": [{ "id": "deepseek/deepseek-v4-flash", "name": "Flash" }] }),
                ),
                None => Reply::text(401, ""),
            },
            "/api/v1/system/configs/desktop%3Aagent%3Adefault-model" => Reply::json(
                200,
                json!({ "external_model_id": "deepseek/deepseek-v4-flash" }),
            ),
            "/api/v1/system/configs/desktop%3Aagent%3Aorchestrator-models" => Reply::json(
                200,
                json!({ "external": [{ "id": "default", "name": "Orchestrator", "planner": { "model_id": "deepseek/deepseek-v4-flash", "reasoning_effort": "high" }, "executor": { "model_id": "deepseek/deepseek-v4-flash" } }] }),
            ),
            // 配错的外部模型 id：FTAI 的清单里没有它
            "/api/v1/system/configs/desktop%3Aexample%3Aexecute-model" => {
                Reply::json(200, json!({ "external_model_id": "deepseek/missing" }))
            }
            _ => Reply::text(404, ""),
        }
    }
}

struct Fixture {
    dir: tempfile::TempDir,
    app: App,
    server: Server,
    users: Arc<Mutex<Vec<(&'static str, &'static str, bool)>>>,
    credentials: Arc<dyn CredentialProvider>,
    routes: Arc<ModelRoutes>,
    changes: Arc<Mutex<Vec<Option<String>>>>,
}

impl Fixture {
    async fn new() -> Fixture {
        let users: Arc<Mutex<Vec<(&'static str, &'static str, bool)>>> = Arc::default();
        let server = Server::start(handler(users.clone())).await;
        let dir = tempfile::tempdir().unwrap();
        let app = App::new();
        app.context()
            .provide(REMOTE, Arc::new(Remote::default()))
            .unwrap();
        let routes = Arc::new(ModelRoutes::default());
        app.context().provide(LLM, routes.clone()).unwrap();
        let credentials: Arc<dyn CredentialProvider> = Arc::new(FileProvider::new(
            app.context().clone(),
            FileConfig {
                home: dir.path().into(),
                path: None,
            },
            Arc::new(|_| None),
        ));
        app.context()
            .provide(CREDENTIALS, credentials.clone())
            .unwrap();
        let changes: Arc<Mutex<Vec<Option<String>>>> = Arc::default();
        let recorder = changes.clone();
        app.context().on::<UserChanged, _, _>(move |user| {
            recorder.lock().unwrap().push(user);
            async {}
        });
        Fixture {
            dir,
            app,
            server,
            users,
            credentials,
            routes,
            changes,
        }
    }

    async fn start(&self) -> Arc<FtaiAccount> {
        self.start_at(&self.server.url).await
    }

    /// 同 [`Fixture::start`]，账号服务在 `account_url`（如连不上的地址）。
    async fn start_at(&self, account_url: &str) -> Arc<FtaiAccount> {
        self.app.register(ftai_plugin_network::plugin()).unwrap();
        self.app
            .register(ftai_plugin_ftai_account::plugin())
            .unwrap();
        self.app
            .compose(&[
                (
                    "network",
                    json!({ "configPath": self.dir.path().join("fetch-proxy.json") }),
                ),
                (
                    "ftai-account",
                    json!({
                        "home": self.dir.path(),
                        "accountBaseUrl": account_url,
                        "ftaiBaseUrl": self.server.url,
                    }),
                ),
            ])
            .unwrap();
        // ftai-account 等 network 装好第一份代理、提供服务后才启用
        assert_eq!(
            self.app.settled("network").await.unwrap(),
            PluginStatus::Active
        );
        assert_eq!(
            self.app.settled("ftai-account").await.unwrap(),
            PluginStatus::Active
        );
        let account = self.app.context().get(FTAI_ACCOUNT).unwrap();
        account.restored().await;
        account
    }

    async fn token(&self) -> Option<String> {
        self.credentials
            .resolve(&reference("FTAI_USER_TOKEN"))
            .await
            .unwrap()
            .map(|resolved| resolved.value)
    }

    /// 路由给的默认模型：(路由, 模型 id)。
    fn default_model(&self) -> Option<(String, String)> {
        self.routes
            .default_model()
            .map(|ModelRef { provider, model }| (provider, model))
    }

    fn providers(&self) -> Vec<String> {
        self.routes
            .routes()
            .into_iter()
            .map(|route| route.provider)
            .collect()
    }
}

/// 没有路由时的原因（`llm` 服务的 `missing`）：要路由的调用等过第一次加载后据此报错。
mod missing_routes {
    use super::*;

    #[tokio::test]
    async fn signed_out_routes_say_so_once_the_first_load_is_done() {
        let fixture = Fixture::new().await;
        fixture.start().await;
        assert!(fixture.providers().is_empty());
        assert_eq!(
            fixture.routes.missing("ftai").as_deref(),
            Some("signed-out")
        );
    }

    #[tokio::test]
    async fn an_unreachable_account_service_is_not_a_sign_out() {
        let fixture = Fixture::new().await;
        fixture
            .credentials
            .set(&reference("FTAI_USER_TOKEN"), "t1")
            .await
            .unwrap();
        let closed = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let unreachable = format!("http://127.0.0.1:{}", closed.local_addr().unwrap().port());
        drop(closed);
        fixture.start_at(&unreachable).await;
        assert_eq!(
            fixture.routes.missing("ftai").as_deref(),
            Some("unreachable")
        );
    }

    #[tokio::test]
    async fn a_published_route_has_no_reason() {
        let fixture = Fixture::new().await;
        fixture.users.lock().unwrap().push(("t1", "u1", false));
        fixture
            .credentials
            .set(&reference("FTAI_USER_TOKEN"), "t1")
            .await
            .unwrap();
        fixture.start().await;
        assert_eq!(fixture.providers(), ["ftai"]);
        assert_eq!(fixture.routes.missing("ftai"), None);
    }
}

mod owner {
    use super::*;

    /// 配置中心按账号下发的模型：取 FTAI 路由的 external_model_id；没有这项、或模型不在这条路由的清单里时为 None。
    #[tokio::test]
    async fn configured_models_follow_the_route_of_the_account() {
        let fixture = Fixture::new().await;
        fixture.users.lock().unwrap().push(("t1", "u1", false));
        fixture
            .credentials
            .set(&reference("FTAI_USER_TOKEN"), "t1")
            .await
            .unwrap();
        let account = fixture.start().await;
        assert_eq!(
            account
                .configured_model("desktop:agent:default-model")
                .await,
            Some(ModelRef {
                provider: "ftai".to_owned(),
                model: "deepseek/deepseek-v4-flash".to_owned(),
            })
        );
        assert_eq!(
            account
                .configured_model("desktop:example:execute-model")
                .await,
            None
        );
        assert_eq!(
            account.configured_model("desktop:example:missing").await,
            None
        );
    }

    #[tokio::test]
    async fn a_rejected_saved_token_is_cleared() {
        let fixture = Fixture::new().await;
        fixture
            .credentials
            .set(&reference("FTAI_USER_TOKEN"), "stale")
            .await
            .unwrap();
        let account = fixture.start().await;
        assert_eq!(account.current_user_id(), None);
        assert_eq!(fixture.token().await, None);
    }

    #[tokio::test]
    async fn browser_sign_in_saves_the_token_announces_the_user_and_sign_out_clears_it() {
        let fixture = Fixture::new().await;
        fixture.users.lock().unwrap().push(("fresh", "u9", false));
        let account = fixture.start().await;
        assert!(fixture.providers().is_empty());

        let start = account.start_sign_in("en-US", "dark").await.unwrap();
        let login = url::Url::parse(&start.login_url).unwrap();
        assert_eq!(login.path(), "/login");
        let pairs: Vec<(String, String)> = login.query_pairs().into_owned().collect();
        assert!(pairs.contains(&("theme".into(), "dark".into())));
        let redirect_uri = &pairs
            .iter()
            .find(|(key, _)| key == "redirect_uri")
            .unwrap()
            .1;
        assert_eq!(
            account.snapshot().sign_in.unwrap().phase,
            SignInPhase::Waiting
        );

        // 浏览器带着令牌回跳
        let mut redirect = url::Url::parse(redirect_uri).unwrap();
        redirect
            .query_pairs_mut()
            .append_pair("ft_acc_user_token", "fresh");
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        assert_eq!(
            client.get(redirect).send().await.unwrap().status().as_u16(),
            303
        );
        assert_eq!(
            account.snapshot().sign_in.unwrap().phase,
            SignInPhase::Succeeded
        );
        assert_eq!(account.current_user_id().as_deref(), Some("u9"));
        assert_eq!(fixture.token().await.as_deref(), Some("fresh"));
        assert_eq!(fixture.providers(), ["ftai"]);
        // 外部主体的默认模型取配置里的 external_model_id
        assert_eq!(
            fixture.default_model(),
            Some(("ftai".to_owned(), "deepseek/deepseek-v4-flash".to_owned()))
        );
        assert_eq!(*fixture.changes.lock().unwrap(), [Some("u9".to_owned())]);

        account.sign_out().await.unwrap();
        assert_eq!(fixture.token().await, None);
        assert_eq!(account.current_user_id(), None);
        assert!(fixture.providers().is_empty());
        assert_eq!(fixture.default_model(), None);
        assert_eq!(
            *fixture.changes.lock().unwrap(),
            [Some("u9".to_owned()), None]
        );
        assert!(
            fixture
                .server
                .taken()
                .iter()
                .any(|request| request.target == "/api/v1/user/logout")
        );
    }
}

/// 换人前的事件 `ftai-account/user-changing`（0.12 `user-changing.test.ts` 的翻译）：新身份对外可见之前按登记顺序逐个等待，
/// 只在 user id 变时发。Rust 的监听者没有返回值，不会挡住切换；0.12「监听抛错」那一例在这里不存在。
mod user_changing {
    use super::*;

    type Seen = Arc<Mutex<Vec<String>>>;

    /// 两个监听者（先登记的等 10ms 再记），记下变化与当时读到的当前用户；`account` 在启动后才放进去，启动恢复时读不到。
    fn listen(fixture: &Fixture) -> (Seen, Arc<OnceLock<Arc<FtaiAccount>>>) {
        let seen: Seen = Arc::default();
        let account: Arc<OnceLock<Arc<FtaiAccount>>> = Arc::default();
        let (first, current) = (seen.clone(), account.clone());
        fixture
            .app
            .context()
            .on::<UserChanging, _, _>(move |change: FtaiUserChange| {
                let (first, current) = (first.clone(), current.clone());
                async move {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                    let now = current.get().and_then(|account| account.current_user_id());
                    first.lock().unwrap().push(format!(
                        "first {:?}->{:?} current={now:?}",
                        change.from, change.to
                    ));
                }
            });
        let second = seen.clone();
        fixture
            .app
            .context()
            .on::<UserChanging, _, _>(move |change: FtaiUserChange| {
                second
                    .lock()
                    .unwrap()
                    .push(format!("second {:?}->{:?}", change.from, change.to));
                async {}
            });
        (seen, account)
    }

    #[tokio::test]
    async fn restoring_signing_out_and_switching_company_announce_only_user_changes_in_order() {
        let fixture = Fixture::new().await;
        fixture.users.lock().unwrap().push(("t1", "u1", false));
        fixture
            .credentials
            .set(&reference("FTAI_USER_TOKEN"), "t1")
            .await
            .unwrap();
        let (seen, slot) = listen(&fixture);
        let account = fixture.start().await;
        let _ = slot.set(account.clone());
        // 启动恢复：from 为空；第一个监听等完才轮到第二个
        assert_eq!(
            *seen.lock().unwrap(),
            [
                r#"first None->Some("u1") current=None"#,
                r#"second None->Some("u1")"#
            ]
        );
        assert_eq!(*fixture.changes.lock().unwrap(), [Some("u1".to_owned())]);

        // 换公司不改 user id，不发
        account.switch_company(Some("7")).await.unwrap();
        assert_eq!(seen.lock().unwrap().len(), 2);

        // 退出：监听期间读到的还是旧用户，之后才是 None
        account.sign_out().await.unwrap();
        assert_eq!(
            seen.lock().unwrap()[2..],
            [
                r#"first Some("u1")->None current=Some("u1")"#,
                r#"second Some("u1")->None"#
            ]
        );
        assert_eq!(account.current_user_id(), None);
        assert_eq!(
            *fixture.changes.lock().unwrap(),
            [Some("u1".to_owned()), None]
        );
    }

    /// 登录主体的通知：恢复登录、同一位用户换公司、退出都发；切到当前所在的公司（主体没变）不发。
    #[tokio::test]
    async fn subject_changes_are_announced_including_company_switches() {
        let fixture = Fixture::new().await;
        fixture.users.lock().unwrap().push(("t1", "u1", false));
        fixture
            .credentials
            .set(&reference("FTAI_USER_TOKEN"), "t1")
            .await
            .unwrap();
        let count = Arc::new(AtomicUsize::new(0));
        let counter = count.clone();
        fixture.app.context().on::<SubjectChanged, _, _>(move |()| {
            counter.fetch_add(1, Ordering::SeqCst);
            async {}
        });
        let account = fixture.start().await;
        assert_eq!(count.load(Ordering::SeqCst), 1);

        // 服务端把这位用户换到内部公司：user id 不变，主体变了
        fixture.users.lock().unwrap()[0].2 = true;
        account.switch_company(Some("0")).await.unwrap();
        assert!(account.current_user_internal());
        assert_eq!(count.load(Ordering::SeqCst), 2);
        account.switch_company(Some("0")).await.unwrap();
        assert_eq!(count.load(Ordering::SeqCst), 2);

        account.sign_out().await.unwrap();
        assert_eq!(count.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn starting_without_a_saved_token_announces_nothing() {
        let fixture = Fixture::new().await;
        let (seen, _) = listen(&fixture);
        let account = fixture.start().await;
        assert!(seen.lock().unwrap().is_empty());
        assert_eq!(account.current_user_id(), None);
    }
}

mod device {
    use super::*;
    use std::collections::VecDeque;

    /// 在假服务上接出设备登录的两个接口：`start` 给一轮 `expires_in` 秒后过期的登录，`token` 依次给出 `polls`，给完之后
    /// 一直是等待中。
    fn serve(fixture: &Fixture, expires_in: f64, polls: Vec<Value>) {
        let base = handler(fixture.users.clone());
        let polls = Mutex::new(VecDeque::from(polls));
        fixture
            .server
            .respond(move |request| match request.target.as_str() {
                "/api/v1/user/login/device/start" => Reply::json(
                    200,
                    json!({
                        "device_code": "secret-device-code",
                        "user_code": "BCDF-GHJK",
                        "verification_uri": "https://account.example/device",
                        "verification_uri_complete": "https://account.example/device?user_code=BCDF-GHJK",
                        "expires_in": expires_in,
                        "interval": 0.01,
                    }),
                ),
                "/api/v1/user/login/device/token" => Reply::json(
                    200,
                    polls
                        .lock()
                        .unwrap()
                        .pop_front()
                        .unwrap_or_else(|| json!({ "status": "pending" })),
                ),
                _ => base(request),
            });
    }

    /// 等这一轮登录有结论。
    async fn settled(account: &FtaiAccount, id: &str) -> SignInPhase {
        for _ in 0..500 {
            let sign_in = account.snapshot().sign_in.unwrap();
            assert_eq!(sign_in.id, id);
            if !matches!(sign_in.phase, SignInPhase::Waiting | SignInPhase::Verifying) {
                return sign_in.phase;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the device sign-in did not settle");
    }

    fn polls(fixture: &Fixture) -> Vec<common::Request> {
        fixture
            .server
            .requests
            .lock()
            .unwrap()
            .iter()
            .filter(|request| request.target == "/api/v1/user/login/device/token")
            .cloned()
            .collect()
    }

    #[tokio::test]
    async fn device_sign_in_polls_until_approved_and_saves_the_token() {
        let fixture = Fixture::new().await;
        fixture.users.lock().unwrap().push(("fresh", "u9", false));
        let account = fixture.start().await;
        serve(
            &fixture,
            600.0,
            vec![
                json!({ "status": "pending" }),
                json!({ "status": "slow_down", "interval": 0.02 }),
                json!({ "status": "approved", "token": "fresh" }),
            ],
        );

        let start = account.start_device_sign_in(None).await.unwrap();
        assert_eq!(start.user_code, "BCDF-GHJK");
        assert_eq!(start.verification_uri, "https://account.example/device");
        assert_eq!(
            start.verification_uri_complete,
            "https://account.example/device?user_code=BCDF-GHJK"
        );
        assert_eq!(start.expires_in, 600);

        assert_eq!(settled(&account, &start.id).await, SignInPhase::Succeeded);
        assert_eq!(account.current_user_id().as_deref(), Some("u9"));
        assert_eq!(fixture.token().await.as_deref(), Some("fresh"));
        assert_eq!(*fixture.changes.lock().unwrap(), [Some("u9".to_owned())]);

        // 发起时报上客户端名与设备名；轮询只带设备码，不带登录态；拿到令牌后不再轮询
        let requests = fixture.server.requests.lock().unwrap().clone();
        let started = requests
            .iter()
            .find(|request| request.target == "/api/v1/user/login/device/start")
            .unwrap();
        let body: Value = serde_json::from_str(&started.body).unwrap();
        assert_eq!(body["client_name"], "FtAi");
        assert!(!body["device_name"].as_str().unwrap().is_empty());
        let polled = polls(&fixture);
        assert_eq!(polled.len(), 3);
        for request in &polled {
            assert_eq!(
                serde_json::from_str::<Value>(&request.body).unwrap(),
                json!({ "device_code": "secret-device-code" })
            );
            assert!(!request.headers.contains_key("authorization"));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(polls(&fixture).len(), 3);
    }

    #[tokio::test]
    async fn a_denied_device_sign_in_counts_as_cancelled() {
        let fixture = Fixture::new().await;
        let account = fixture.start().await;
        serve(&fixture, 600.0, vec![json!({ "status": "denied" })]);
        let start = account.start_device_sign_in(None).await.unwrap();
        assert_eq!(settled(&account, &start.id).await, SignInPhase::Cancelled);
        assert_eq!(fixture.token().await, None);
    }

    /// 服务端说过期了，或到了发起时给的期限：都是已过期。
    #[tokio::test]
    async fn a_device_sign_in_expires() {
        let fixture = Fixture::new().await;
        let account = fixture.start().await;
        serve(&fixture, 600.0, vec![json!({ "status": "expired" })]);
        let start = account.start_device_sign_in(None).await.unwrap();
        assert_eq!(settled(&account, &start.id).await, SignInPhase::Expired);

        serve(&fixture, 0.05, Vec::new());
        let start = account.start_device_sign_in(None).await.unwrap();
        assert_eq!(settled(&account, &start.id).await, SignInPhase::Expired);
    }

    #[tokio::test]
    async fn cancelling_a_device_sign_in_stops_the_polling() {
        let fixture = Fixture::new().await;
        let account = fixture.start().await;
        serve(&fixture, 600.0, Vec::new());
        let start = account.start_device_sign_in(None).await.unwrap();
        // 别的一轮的 id 不算
        account.cancel_sign_in("someone-else");
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            account.snapshot().sign_in.unwrap().phase,
            SignInPhase::Waiting
        );

        account.cancel_sign_in(&start.id);
        assert_eq!(settled(&account, &start.id).await, SignInPhase::Cancelled);
        let seen = polls(&fixture).len();
        assert!(seen > 0);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(polls(&fixture).len(), seen);
    }

    /// 在假服务上接出添加登记的两个接口，要 `t1` 的登录态。`status` 是查询时回的内容。
    fn serve_enrollment(fixture: &Fixture, status: Value) {
        let base = handler(fixture.users.clone());
        fixture.server.respond(move |request| {
            let path = request.target.split('?').next().unwrap_or_default();
            if path != "/api/v1/user/login/device/enroll" {
                return base(request);
            }
            if request.headers.get("authorization").map(String::as_str) != Some("Bearer t1") {
                return Reply::text(401, "");
            }
            match request.method.as_str() {
                "POST" => Reply::json(200, json!({ "expires_in": 600 })),
                _ => Reply::json(200, status.clone()),
            }
        });
    }

    async fn signed_in(fixture: &Fixture) -> Arc<FtaiAccount> {
        fixture.users.lock().unwrap().push(("t1", "u1", false));
        fixture
            .credentials
            .set(&reference("FTAI_USER_TOKEN"), "t1")
            .await
            .unwrap();
        fixture.start().await
    }

    const ENROLLMENT: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    /// 桌面端登记一次添加：带这台电脑的登录态（只放在 Authorization 头里）与自述，之后查得到新机器发起的登录。
    #[tokio::test]
    async fn an_enrollment_is_registered_then_reports_the_device_that_started() {
        let fixture = Fixture::new().await;
        let account = signed_in(&fixture).await;
        serve_enrollment(
            &fixture,
            json!({
                "status": "pending",
                "expires_in": 540,
                "verification_uri": "https://account.example/verify/device?request=r1",
                "device": {
                    "client_name": "FtAi",
                    "device_name": "build-server-01",
                    "device_id": "d1",
                    "ip": "198.51.100.9",
                    "created_at": "2026-11-10 19:00:00",
                },
            }),
        );

        assert_eq!(account.enroll_device(ENROLLMENT).await.unwrap(), 600);
        let registered = fixture
            .server
            .requests
            .lock()
            .unwrap()
            .iter()
            .find(|request| request.method == "POST" && request.target.ends_with("/enroll"))
            .map(|request| serde_json::from_str::<Value>(&request.body).unwrap())
            .unwrap();
        assert_eq!(registered["enrollment"], ENROLLMENT);
        assert_eq!(registered["client_name"], "FtAi");
        assert!(
            registered["device_name"]
                .as_str()
                .is_some_and(|name| !name.is_empty())
        );

        let DeviceEnrollmentStatus::Pending {
            device,
            verification_uri,
        } = account.device_enrollment(ENROLLMENT).await.unwrap()
        else {
            panic!("expected a pending enrollment");
        };
        assert_eq!(
            verification_uri,
            "https://account.example/verify/device?request=r1"
        );
        assert_eq!(device.device_name, "build-server-01");
        assert_eq!(device.device_id, "d1");
        assert_eq!(device.ip.as_deref(), Some("198.51.100.9"));
        // 东八区 2026-11-10 19:00:00 = UTC 11:00:00
        assert_eq!(device.created_at, Some(1_794_308_400_000));
    }

    #[tokio::test]
    async fn an_enrollment_reports_each_of_its_other_states() {
        for (status, expected) in [
            ("waiting", DeviceEnrollmentStatus::Waiting),
            ("denied", DeviceEnrollmentStatus::Denied),
            ("expired", DeviceEnrollmentStatus::Expired),
        ] {
            let fixture = Fixture::new().await;
            let account = signed_in(&fixture).await;
            serve_enrollment(&fixture, json!({ "status": status, "expires_in": 0 }));
            assert_eq!(
                account.device_enrollment(ENROLLMENT).await.unwrap(),
                expected
            );
        }
    }

    #[tokio::test]
    async fn an_enrollment_needs_this_computer_signed_in() {
        let fixture = Fixture::new().await;
        let account = fixture.start().await;
        serve_enrollment(&fixture, json!({ "status": "waiting", "expires_in": 600 }));
        assert_eq!(
            account.enroll_device(ENROLLMENT).await.unwrap_err().code,
            "ftai-account/signed-out"
        );
        assert_eq!(
            account
                .device_enrollment(ENROLLMENT)
                .await
                .unwrap_err()
                .code,
            "ftai-account/signed-out"
        );
    }

    /// 新机器发起设备登录时带上登记标识与自己的设备标识；账号服务不认这次登记时有单独的错误码。
    #[tokio::test]
    async fn a_device_sign_in_carries_its_enrollment_and_a_rejected_one_has_its_own_code() {
        let fixture = Fixture::new().await;
        let account = fixture.start().await;
        serve(&fixture, 600.0, Vec::new());
        let enrollment = DeviceEnrollment {
            id: ENROLLMENT.to_owned(),
            device_id: "d1".to_owned(),
        };
        account
            .start_device_sign_in(Some(&enrollment))
            .await
            .unwrap();
        let started = fixture
            .server
            .requests
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|request| request.target == "/api/v1/user/login/device/start")
            .map(|request| serde_json::from_str::<Value>(&request.body).unwrap())
            .unwrap();
        assert_eq!(started["enrollment"], ENROLLMENT);
        assert_eq!(started["device_id"], "d1");

        let base = handler(fixture.users.clone());
        fixture.server.respond(move |request| {
            if request.target == "/api/v1/user/login/device/start" {
                return Reply::json(400, json!({ "msg": "登记无效或已过期", "code": -1 }));
            }
            base(request)
        });
        assert_eq!(
            account
                .start_device_sign_in(Some(&enrollment))
                .await
                .unwrap_err()
                .code,
            "ftai-account/device-enrollment-invalid"
        );
        // 别的拒绝（如发起得太频繁）不当作登记不被认
        let base = handler(fixture.users.clone());
        fixture.server.respond(move |request| {
            if request.target == "/api/v1/user/login/device/start" {
                return Reply::json(400, json!({ "msg": "请求过于频繁", "code": -1 }));
            }
            base(request)
        });
        assert_eq!(
            account
                .start_device_sign_in(Some(&enrollment))
                .await
                .unwrap_err()
                .code,
            "ftai-account/rejected"
        );
    }

    /// 新的一轮顶掉上一轮：上一轮停止轮询，状态是新的一轮的。
    #[tokio::test]
    async fn a_new_device_sign_in_replaces_the_previous_one() {
        let fixture = Fixture::new().await;
        fixture.users.lock().unwrap().push(("fresh", "u9", false));
        let account = fixture.start().await;
        serve(&fixture, 600.0, Vec::new());
        let first = account.start_device_sign_in(None).await.unwrap();
        serve(
            &fixture,
            600.0,
            vec![json!({ "status": "approved", "token": "fresh" })],
        );
        let second = account.start_device_sign_in(None).await.unwrap();
        assert_ne!(first.id, second.id);
        assert_eq!(settled(&account, &second.id).await, SignInPhase::Succeeded);
        assert_eq!(fixture.token().await.as_deref(), Some("fresh"));
    }
}

mod ftshare {
    //! 给插件换 FTShare 令牌（docs/plugins/capabilities.md）：用登录令牌做令牌交换，按登录令牌缓存，用到一半有效期重换。
    use super::*;

    /// 在假服务上接出 `/oauth2/token`：认得的登录令牌换出 `ft-<序号>`，有效期 `expires_in` 秒；不认得的按 `invalid_grant`。
    /// `refuse` 给了时一律按它拒绝（如客户端不被允许）。
    fn serve(fixture: &Fixture, expires_in: f64, refuse: Option<&'static str>) {
        let base = handler(fixture.users.clone());
        let users = fixture.users.clone();
        let issued = AtomicUsize::new(0);
        fixture
            .server
            .respond(move |request| match request.target.as_str() {
                "/oauth2/token" => {
                    if let Some(error) = refuse {
                        return Reply::json(400, json!({ "error": error }));
                    }
                    let form: std::collections::HashMap<String, String> =
                        url::form_urlencoded::parse(request.body.as_bytes())
                            .into_owned()
                            .collect();
                    let known = users.lock().unwrap().iter().any(|(token, _, _)| {
                        form.get("subject_token").map(String::as_str) == Some(*token)
                    });
                    if !known {
                        return Reply::json(400, json!({ "error": "invalid_grant" }));
                    }
                    let n = issued.fetch_add(1, Ordering::SeqCst) + 1;
                    Reply::json(
                        200,
                        json!({
                            "access_token": format!("ft-{n}"),
                            "issued_token_type": "urn:ietf:params:oauth:token-type:access_token",
                            "token_type": "Bearer",
                            "expires_in": expires_in,
                        }),
                    )
                }
                _ => base(request),
            });
    }

    fn exchanges(fixture: &Fixture) -> Vec<std::collections::HashMap<String, String>> {
        fixture
            .server
            .requests
            .lock()
            .unwrap()
            .iter()
            .filter(|request| request.target == "/oauth2/token")
            .map(|request| {
                url::form_urlencoded::parse(request.body.as_bytes())
                    .into_owned()
                    .collect()
            })
            .collect()
    }

    async fn signed_in(fixture: &Fixture) -> Arc<FtaiAccount> {
        fixture.users.lock().unwrap().push(("t1", "u1", false));
        fixture
            .credentials
            .set(&reference("FTAI_USER_TOKEN"), "t1")
            .await
            .unwrap();
        fixture.start().await
    }

    #[tokio::test]
    async fn the_login_token_is_exchanged_once_and_reused_while_fresh() {
        let fixture = Fixture::new().await;
        serve(&fixture, 1800.0, None);
        let account = signed_in(&fixture).await;
        let first = account.ftshare_token().await.unwrap();
        assert_eq!(first.token, "ft-1");
        assert_eq!(first.user_id, "u1");
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        assert!(first.expires_at > now + 1_700_000 && first.expires_at <= now + 1_800_000);
        assert_eq!(account.ftshare_token().await.unwrap(), first);
        let sent = exchanges(&fixture);
        assert_eq!(sent.len(), 1);
        let form = &sent[0];
        assert_eq!(
            form["grant_type"],
            "urn:ietf:params:oauth:grant-type:token-exchange"
        );
        assert_eq!(form["client_id"], "ftai-desktop");
        assert_eq!(form["subject_token"], "t1");
        assert_eq!(
            form["subject_token_type"],
            "urn:ietf:params:oauth:token-type:jwt"
        );
        assert_eq!(form["resource"], "https://gw.ft.tech/ftshare/mcp");
        assert_eq!(form["scope"], "ftshare_subscribe");
    }

    #[tokio::test]
    async fn a_token_past_half_its_lifetime_is_exchanged_again() {
        let fixture = Fixture::new().await;
        serve(&fixture, 0.2, None);
        let account = signed_in(&fixture).await;
        assert_eq!(account.ftshare_token().await.unwrap().token, "ft-1");
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(account.ftshare_token().await.unwrap().token, "ft-2");
    }

    #[tokio::test]
    async fn without_a_usable_login_there_is_no_token() {
        let fixture = Fixture::new().await;
        serve(&fixture, 1800.0, None);
        let account = fixture.start().await;
        assert_eq!(
            account.ftshare_token().await.unwrap_err().code,
            "ftai-account/signed-out"
        );
        assert!(exchanges(&fixture).is_empty());

        // 登录令牌被交换拒绝（失效、停用、主体已不成立）也当作没登录
        let fixture = Fixture::new().await;
        let account = signed_in(&fixture).await;
        serve(&fixture, 1800.0, Some("invalid_grant"));
        assert_eq!(
            account.ftshare_token().await.unwrap_err().code,
            "ftai-account/signed-out"
        );
    }

    #[tokio::test]
    async fn other_refusals_are_reported_as_rejected() {
        let fixture = Fixture::new().await;
        let account = signed_in(&fixture).await;
        serve(&fixture, 1800.0, Some("unauthorized_client"));
        let error = account.ftshare_token().await.unwrap_err();
        assert_eq!(error.code, "ftai-account/rejected");
    }
}

mod ftshare_api_key {
    //! 给内置数据源取 FTShare 长期 API Key（`GET /api/v1/ft-api/key`）：取第一条已启用且非空的 token，按登录令牌内存缓存，
    //! `refresh` 时重拉，换人或退出不再沿用。
    use crate::common::Request;

    use super::*;

    fn requests_for_key(fixture: &Fixture) -> Vec<Request> {
        fixture
            .server
            .requests
            .lock()
            .unwrap()
            .iter()
            .filter(|request| request.target == "/api/v1/ft-api/key")
            .cloned()
            .collect()
    }

    async fn signed_in(fixture: &Fixture) -> Arc<FtaiAccount> {
        fixture.users.lock().unwrap().push(("t1", "u1", false));
        fixture
            .credentials
            .set(&reference("FTAI_USER_TOKEN"), "t1")
            .await
            .unwrap();
        fixture.start().await
    }

    #[tokio::test]
    async fn picks_first_enabled_token_caches_and_refreshes_on_demand() {
        let fixture = Fixture::new().await;
        let base = handler(fixture.users.clone());
        let calls = AtomicUsize::new(0);
        fixture
            .server
            .respond(move |request| match request.target.as_str() {
                "/api/v1/ft-api/key" => {
                    let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                    Reply::json(
                        200,
                        json!({
                            "has_key": true,
                            "user_id": "u1",
                            "apikeys": [
                                { "id": "k0", "token": "ftshare_sk_disabled", "enabled": false },
                                { "id": "k1", "token": "   ", "enabled": true },
                                { "id": "k2", "token": format!("  ftshare_sk_{n}  "), "enabled": true },
                                { "id": "k3", "token": "ftshare_sk_later", "enabled": true },
                            ],
                        }),
                    )
                }
                _ => base(request),
            });
        let account = signed_in(&fixture).await;
        assert_eq!(
            account.ftshare_api_key(false).await.unwrap().as_deref(),
            Some("ftshare_sk_1")
        );
        // 同一登录令牌下复用内存缓存，不重复请求服务端
        assert_eq!(
            account.ftshare_api_key(false).await.unwrap().as_deref(),
            Some("ftshare_sk_1")
        );
        assert_eq!(requests_for_key(&fixture).len(), 1);
        let sent = &requests_for_key(&fixture)[0];
        assert_eq!(
            sent.headers.get("authorization").map(String::as_str),
            Some("Bearer t1")
        );

        // refresh = true 绕过缓存重新拉取，并更新缓存
        assert_eq!(
            account.ftshare_api_key(true).await.unwrap().as_deref(),
            Some("ftshare_sk_2")
        );
        assert_eq!(
            account.ftshare_api_key(false).await.unwrap().as_deref(),
            Some("ftshare_sk_2")
        );
        assert_eq!(requests_for_key(&fixture).len(), 2);
    }

    #[tokio::test]
    async fn returns_none_when_no_enabled_key_and_handles_signed_out_or_bad_shape() {
        let fixture = Fixture::new().await;
        let account = fixture.start().await;
        assert_eq!(
            account.ftshare_api_key(false).await.unwrap_err().code,
            "ftai-account/signed-out"
        );
        assert!(requests_for_key(&fixture).is_empty());

        let fixture = Fixture::new().await;
        let base = handler(fixture.users.clone());
        fixture
            .server
            .respond(move |request| match request.target.as_str() {
                "/api/v1/ft-api/key" => Reply::json(
                    200,
                    json!({
                        "has_key": false,
                        "apikeys": [{ "id": "k0", "token": "ftshare_sk_off", "enabled": false }],
                    }),
                ),
                _ => base(request),
            });
        let account = signed_in(&fixture).await;
        assert_eq!(account.ftshare_api_key(false).await.unwrap(), None);

        let fixture = Fixture::new().await;
        let base = handler(fixture.users.clone());
        fixture
            .server
            .respond(move |request| match request.target.as_str() {
                "/api/v1/ft-api/key" => Reply::json(200, json!({ "has_key": true })),
                _ => base(request),
            });
        let account = signed_in(&fixture).await;
        assert_eq!(
            account.ftshare_api_key(false).await.unwrap_err().code,
            "ftai-account/invalid-response"
        );
    }

    #[tokio::test]
    async fn sign_out_clears_cached_key_and_rejects_further_calls() {
        let fixture = Fixture::new().await;
        let base = handler(fixture.users.clone());
        fixture
            .server
            .respond(move |request| match request.target.as_str() {
                "/api/v1/ft-api/key" => Reply::json(
                    200,
                    json!({
                        "has_key": true,
                        "apikeys": [{ "id": "k1", "token": "ftshare_sk_1", "enabled": true }],
                    }),
                ),
                _ => base(request),
            });
        let account = signed_in(&fixture).await;
        assert_eq!(
            account.ftshare_api_key(false).await.unwrap().as_deref(),
            Some("ftshare_sk_1")
        );
        account.sign_out().await.unwrap();
        assert_eq!(
            account.ftshare_api_key(false).await.unwrap_err().code,
            "ftai-account/signed-out"
        );
    }
}

mod tracking {
    use super::*;
    use ftai_plugin_ftai_account::{
        MAX_TRACKING_PROPERTIES_BYTES, MAX_TRACKING_PROPERTY_CHARS, sanitize_tracking_properties,
    };
    use serde_json::Map;

    async fn start_with_tracking(
        fixture: &Fixture,
        tracking_enabled: Option<bool>,
    ) -> Arc<FtaiAccount> {
        fixture.users.lock().unwrap().push(("tok", "u1", false));
        fixture
            .credentials
            .set(&reference("FTAI_USER_TOKEN"), "tok")
            .await
            .unwrap();
        fixture.app.register(ftai_plugin_network::plugin()).unwrap();
        fixture
            .app
            .register(ftai_plugin_ftai_account::plugin())
            .unwrap();
        let mut config = json!({
            "home": fixture.dir.path(),
            "accountBaseUrl": fixture.server.url,
            "ftaiBaseUrl": fixture.server.url,
            "appVersion": "0.15.2",
        });
        if let Some(enabled) = tracking_enabled {
            config["trackingEnabled"] = json!(enabled);
        }
        fixture
            .app
            .compose(&[
                (
                    "network",
                    json!({ "configPath": fixture.dir.path().join("fetch-proxy.json") }),
                ),
                ("ftai-account", config),
            ])
            .unwrap();
        assert_eq!(
            fixture.app.settled("network").await.unwrap(),
            PluginStatus::Active
        );
        assert_eq!(
            fixture.app.settled("ftai-account").await.unwrap(),
            PluginStatus::Active
        );
        let account = fixture.app.context().get(FTAI_ACCOUNT).unwrap();
        account.restored().await;
        account
    }

    #[test]
    fn sanitize_keeps_scalars_truncates_strings_and_drops_nested_or_oversized() {
        let mut ok = Map::new();
        ok.insert("source_id".into(), json!("ftshare"));
        ok.insert("ok".into(), json!(true));
        ok.insert("duration_ms".into(), json!(42));
        ok.insert("error_kind".into(), Value::Null);
        ok.insert(
            "long".into(),
            json!("中".repeat(MAX_TRACKING_PROPERTY_CHARS + 20)),
        );
        let cleaned = sanitize_tracking_properties(&ok).unwrap();
        assert_eq!(cleaned["source_id"], json!("ftshare"));
        assert_eq!(cleaned["ok"], json!(true));
        assert_eq!(cleaned["duration_ms"], json!(42));
        assert_eq!(cleaned["error_kind"], Value::Null);
        assert_eq!(
            cleaned["long"].as_str().unwrap().chars().count(),
            MAX_TRACKING_PROPERTY_CHARS
        );

        let mut nested_obj = Map::new();
        nested_obj.insert("params".into(), json!({ "code": "600000" }));
        assert!(sanitize_tracking_properties(&nested_obj).is_none());

        let mut nested_arr = Map::new();
        nested_arr.insert("items".into(), json!(["a"]));
        assert!(sanitize_tracking_properties(&nested_arr).is_none());

        let mut oversized = Map::new();
        for index in 0..40 {
            oversized.insert(
                format!("key_{index}"),
                json!("z".repeat(MAX_TRACKING_PROPERTY_CHARS)),
            );
        }
        assert!(serde_json::to_string(&oversized).unwrap().len() > MAX_TRACKING_PROPERTIES_BYTES);
        assert!(sanitize_tracking_properties(&oversized).is_none());
    }

    #[tokio::test]
    async fn debug_default_skips_reporting_and_explicit_enabled_delivers_sanitized_events() {
        // debug 构建下缺省 trackingEnabled 为关闭，埋点不会发往服务端。
        let skipped = Fixture::new().await;
        let base = handler(skipped.users.clone());
        skipped
            .server
            .respond(move |request| match request.target.as_str() {
                "/api/v1/event" => Reply::json(200, json!({})),
                _ => base(request),
            });
        let account = start_with_tracking(&skipped, None).await;
        let mut props = Map::new();
        props.insert("source_id".into(), json!("ftshare"));
        account.track("data_source.query".into(), props);
        tokio::time::sleep(Duration::from_millis(80)).await;
        let event_requests: Vec<_> = skipped
            .server
            .taken()
            .into_iter()
            .filter(|request| request.target == "/api/v1/event")
            .collect();
        assert!(event_requests.is_empty());

        // 显式开启后，合法标量事件正常发出，非法嵌套属性被整条丢弃。
        let enabled = Fixture::new().await;
        let base = handler(enabled.users.clone());
        enabled
            .server
            .respond(move |request| match request.target.as_str() {
                "/api/v1/event" => Reply::json(200, json!({})),
                _ => base(request),
            });
        let account = start_with_tracking(&enabled, Some(true)).await;
        let mut bad = Map::new();
        bad.insert("params".into(), json!({ "secret": "x" }));
        account.track("data_source.query".into(), bad);
        account.track("   ".into(), Map::new());

        let mut good = Map::new();
        good.insert("source_id".into(), json!("ftshare"));
        good.insert("ok".into(), json!(true));
        account.track("data_source.query".into(), good);

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let delivered = loop {
            let events: Vec<_> = enabled
                .server
                .taken()
                .into_iter()
                .filter(|request| request.target == "/api/v1/event")
                .collect();
            if !events.is_empty() {
                break events;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "tracking event was not delivered"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        assert_eq!(delivered.len(), 1);
        let payload: Value = serde_json::from_str(&delivered[0].body).unwrap();
        assert_eq!(
            payload,
            json!({
                "event": "data_source.query",
                "platform": "desktop",
                "app_version": "0.15.2",
                "properties": {
                    "source_id": "ftshare",
                    "ok": true,
                }
            })
        );
    }
}
