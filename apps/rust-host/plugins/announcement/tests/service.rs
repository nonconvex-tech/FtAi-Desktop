//! 服务层（由 0.12 的 `service.test.ts` 翻译）：账号与出网用真的插件，FTAI 服务端是本机的假服务器；经宿主协议调用。
//! 路径与定向参数、带登录身份、失败的归类。

mod common;

use std::sync::Arc;
use std::time::Duration;

use common::{Reply, Request, Server};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_credentials_keyring::{CREDENTIALS, CredentialProvider, CredentialRef};
use ftai_remote::{REMOTE, Remote, serve_connection};
use serde_json::{Value, json};
use tokio::sync::mpsc;

/// 这台机器的 `process.platform`。
const PLATFORM: &str = if cfg!(target_os = "macos") {
    "darwin"
} else if cfg!(windows) {
    "win32"
} else {
    "linux"
};

struct Lines(mpsc::UnboundedReceiver<String>);

impl futures::Stream for Lines {
    type Item = String;
    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<String>> {
        self.0.poll_recv(cx)
    }
}

struct Harness {
    _dir: tempfile::TempDir,
    _app: App,
    server: Server,
    to_host: mpsc::UnboundedSender<String>,
    from_host: mpsc::UnboundedReceiver<String>,
    next_id: u64,
}

struct Options {
    /// 登录着（令牌 t1 是用户 u1）。
    signed_in: bool,
    /// 组合里有账号插件。
    account: bool,
    app_version: Option<&'static str>,
    /// FTAI 服务端连得上（否则指向一个没人监听的端口，账号服务照常）。
    ftai_reachable: bool,
}

impl Default for Options {
    fn default() -> Options {
        Options {
            signed_in: true,
            account: true,
            app_version: Some("0.11.14"),
            ftai_reachable: true,
        }
    }
}

/// `answer` 回答公告接口的请求；账号服务的当前用户由这里回答。
async fn harness(
    options: Options,
    answer: impl Fn(&Request) -> Reply + Send + Sync + 'static,
) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(move |request: &Request| {
        if request.target == "/api/v1/user/current" {
            return if request.headers.get("authorization").map(String::as_str) == Some("Bearer t1") {
                Reply::json(
                    200,
                    json!({ "code": 0, "data": { "id": "u1", "name": "u1", "email": "", "context": { "active_company_id": null } } }),
                )
            } else {
                Reply::text(401, "")
            };
        }
        answer(request)
    })
    .await;

    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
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
    if options.signed_in {
        credentials
            .set(&CredentialRef::new("FTAI_USER_TOKEN").unwrap(), "t1")
            .await
            .unwrap();
    }
    app.register(ftai_plugin_network::plugin()).unwrap();
    app.register(ftai_plugin_ftai_account::plugin()).unwrap();
    app.register(ftai_plugin_announcement::plugin()).unwrap();
    let mut rows = vec![(
        "network",
        json!({ "configPath": dir.path().join("fetch-proxy.json") }),
    )];
    if options.account {
        let ftai_base_url = if options.ftai_reachable {
            server.url.clone()
        } else {
            "http://127.0.0.1:1".to_owned()
        };
        rows.push((
            "ftai-account",
            json!({ "home": dir.path(), "accountBaseUrl": server.url, "ftaiBaseUrl": ftai_base_url }),
        ));
    }
    rows.push(("announcement", json!({ "appVersion": options.app_version })));
    app.compose(&rows).unwrap();
    for (plugin, _) in &rows {
        assert_eq!(
            app.settled(plugin).await.unwrap(),
            PluginStatus::Active,
            "{plugin}"
        );
    }

    let (to_host, incoming) = mpsc::unbounded_channel();
    let (outgoing, from_host) = mpsc::unbounded_channel();
    tokio::spawn(serve_connection(remote, Lines(incoming), outgoing));
    Harness {
        _dir: dir,
        _app: app,
        server,
        to_host,
        from_host,
        next_id: 1,
    }
}

impl Harness {
    async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.next_id;
        self.next_id += 1;
        self.to_host
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        let frame = tokio::time::timeout(Duration::from_secs(20), self.from_host.recv())
            .await
            .expect("remote call timed out")
            .unwrap();
        let frame: Value = serde_json::from_str(&frame).unwrap();
        match frame.get("error") {
            Some(error) => Err(error.clone()),
            None => Ok(frame["result"].clone()),
        }
    }

    /// 发到公告接口的请求（不含账号恢复登录的那次）：方法、路径、请求体、是否带登录头。
    fn announcement_requests(&self) -> Vec<(String, String, String, bool)> {
        self.server
            .taken()
            .into_iter()
            .filter(|request| request.target.starts_with("/api/v1/desktop/announcements"))
            .map(|request| {
                let signed =
                    request.headers.get("authorization").map(String::as_str) == Some("Bearer t1");
                (request.method, request.target, request.body, signed)
            })
            .collect()
    }
}

fn code(result: Result<Value, Value>) -> String {
    result.unwrap_err()["code"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn active_asks_as_the_user_with_platform_and_version_and_returns_the_json() {
    let list = json!([{ "id": "a1", "title": "维护通知" }]);
    let answer = list.clone();
    let mut h = harness(Options::default(), move |_| {
        Reply::json(200, answer.clone())
    })
    .await;
    assert_eq!(
        h.call("ftaiAnnouncement.active", Value::Null)
            .await
            .unwrap(),
        list
    );
    assert_eq!(
        h.announcement_requests(),
        [(
            "GET".to_owned(),
            format!("/api/v1/desktop/announcements/active?platform={PLATFORM}&version=0.11.14"),
            String::new(),
            true
        )]
    );
}

#[tokio::test]
async fn without_an_app_version_no_version_is_sent() {
    let mut h = harness(
        Options {
            app_version: None,
            ..Options::default()
        },
        |_| Reply::json(200, json!([])),
    )
    .await;
    h.call("ftaiAnnouncement.active", Value::Null)
        .await
        .unwrap();
    assert_eq!(
        h.announcement_requests()[0].1,
        format!("/api/v1/desktop/announcements/active?platform={PLATFORM}")
    );
}

#[tokio::test]
async fn signed_out_sends_nothing_and_a_rejected_token_counts_as_signed_out() {
    let mut signed_out = harness(
        Options {
            signed_in: false,
            ..Options::default()
        },
        |_| Reply::json(200, json!([])),
    )
    .await;
    assert_eq!(
        code(
            signed_out
                .call("ftaiAnnouncement.active", Value::Null)
                .await
        ),
        "ftai-announcement/signed-out"
    );
    assert_eq!(signed_out.announcement_requests(), []);

    let mut rejected = harness(Options::default(), |_| Reply::text(401, "")).await;
    assert_eq!(
        code(rejected.call("ftaiAnnouncement.active", Value::Null).await),
        "ftai-announcement/signed-out"
    );
}

#[tokio::test]
async fn non_2xx_non_json_failed_requests_and_a_missing_account_are_unavailable() {
    let answers: [fn(&Request) -> Reply; 2] = [
        |_| Reply::text(502, ""),
        |_| Reply::text(200, "<html>gateway</html>"),
    ];
    for answer in answers {
        let mut h = harness(Options::default(), answer).await;
        assert_eq!(
            code(h.call("ftaiAnnouncement.active", Value::Null).await),
            "ftai-announcement/unavailable"
        );
    }
    for options in [
        Options {
            ftai_reachable: false,
            ..Options::default()
        },
        Options {
            account: false,
            ..Options::default()
        },
    ] {
        let mut h = harness(options, |_| Reply::json(200, json!([]))).await;
        assert_eq!(
            code(h.call("ftaiAnnouncement.active", Value::Null).await),
            "ftai-announcement/unavailable"
        );
    }
}

#[tokio::test]
async fn receipts_post_to_the_announcement_with_an_encoded_id() {
    let mut h = harness(Options::default(), |_| Reply::text(204, "")).await;
    assert_eq!(
        h.call(
            "ftaiAnnouncement.receipt",
            json!({ "id": "a/1", "action": "dismiss" })
        )
        .await
        .unwrap(),
        Value::Null
    );
    assert_eq!(
        h.announcement_requests(),
        [(
            "POST".to_owned(),
            "/api/v1/desktop/announcements/a%2F1/receipts".to_owned(),
            json!({ "action": "dismiss" }).to_string(),
            true
        )]
    );
}

#[tokio::test]
async fn receipt_failures_are_classified_the_same_way() {
    let mut h = harness(Options::default(), |_| Reply::text(500, "")).await;
    assert_eq!(
        code(
            h.call(
                "ftaiAnnouncement.receipt",
                json!({ "id": "a1", "action": "impression" })
            )
            .await
        ),
        "ftai-announcement/unavailable"
    );
}
