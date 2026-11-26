//! `ctx.ftshare.accessToken()` 跨进程（docs/rust-host/plugin-capabilities.md）：真起插件进程，内联的第三方插件只经公开 SDK；账号插件连
//! 一个假的账号服务，测试扮演桌面端答授权请求。核对授权的三种答复、按插件 × 用户记下的授权、令牌的缓存，以及没登录、没有桌面端
//! 在等时的结论。
//!
//! 要先构建 TS 一侧：`pnpm --filter @ftai/plugin-runtime build`；找不到 node 或构建产物时跳过。

use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use ftai_agent::remote::EngineConfig;
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_credentials_keyring::{CREDENTIALS, CredentialProvider, CredentialRef};
use ftai_plugin_host::TS_PLUGINS;
use ftai_remote::{REMOTE, Remote};
use serde_json::{Value, json};

#[path = "support/artifacts.rs"]
mod artifacts;

const PLUGIN: &str = "g-ftshare";

/// 等 `__GO__` 出现后取四次令牌（`__PARALLEL__` 时同时取，否则一次接一次），结果按顺序写进 `__RESULT__`。等信号是为了让测试先订阅
/// 授权请求。
const PROBE: &str = r#"import { existsSync, writeFileSync } from 'node:fs'

export const name = 'g-ftshare'
export const inject = ['ftshare']

export function apply(ctx) {
  const take = async () => {
    try {
      return { ok: await ctx.ftshare.accessToken() }
    } catch (error) {
      return { code: error.code ?? null, message: String(error.message ?? error) }
    }
  }
  void (async () => {
    while (!existsSync('__GO__')) await new Promise((resolve) => setTimeout(resolve, 20))
    const results = []
    if (__PARALLEL__) results.push(...await Promise.all([take(), take(), take(), take()]))
    else for (let i = 0; i < 4; i++) results.push(await take())
    writeFileSync('__RESULT__', JSON.stringify(results))
  })()
}
"#;

/// 假的账号服务：登录令牌 `t1` 是用户 `u1`；`/oauth2/token` 用 `t1` 换出 `ft-<序号>`，记下换了几次。
#[derive(Clone, Default)]
struct Account {
    exchanges: Arc<AtomicUsize>,
}

async fn current(headers: HeaderMap) -> (StatusCode, axum::Json<Value>) {
    if headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        == Some("Bearer t1")
    {
        (
            StatusCode::OK,
            axum::Json(
                json!({ "code": 0, "data": { "id": "u1", "name": "u1", "email": "", "context": { "active_company_id": null } } }),
            ),
        )
    } else {
        (StatusCode::UNAUTHORIZED, axum::Json(Value::Null))
    }
}

async fn token(State(account): State<Account>, body: String) -> (StatusCode, axum::Json<Value>) {
    let form: std::collections::HashMap<String, String> =
        url::form_urlencoded::parse(body.as_bytes())
            .into_owned()
            .collect();
    if form.get("subject_token").map(String::as_str) != Some("t1") {
        return (
            StatusCode::BAD_REQUEST,
            axum::Json(json!({ "error": "invalid_grant" })),
        );
    }
    let n = account.exchanges.fetch_add(1, Ordering::SeqCst) + 1;
    (
        StatusCode::OK,
        axum::Json(
            json!({ "access_token": format!("ft-{n}"), "token_type": "Bearer", "expires_in": 1800 }),
        ),
    )
}

async fn start_account(account: Account) -> String {
    let app = Router::new()
        .route("/api/v1/user/current", get(current))
        .route("/oauth2/token", post(token))
        .with_state(account);
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

/// 起宿主：Agent 核心、出网、账号插件与插件进程（带探针插件）；`signed_in` 时先存好登录令牌，`parallel` 时探针同时取令牌。
async fn start(
    home: &Path,
    url: &str,
    signed_in: bool,
    parallel: bool,
) -> Option<(App, Arc<Remote>)> {
    let runner = artifacts::runner_with(&[])?;
    let entry = home.join(format!("{PLUGIN}.mjs"));
    let path = |name: &str| home.join(name).to_string_lossy().replace('\\', "/");
    std::fs::write(
        &entry,
        PROBE
            .replace("__GO__", &path("go"))
            .replace("__RESULT__", &path("result.json"))
            .replace("__PARALLEL__", if parallel { "true" } else { "false" }),
    )
    .unwrap();
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    let credentials: Arc<dyn CredentialProvider> = Arc::new(FileProvider::new(
        app.context().clone(),
        FileConfig {
            home: home.to_path_buf(),
            path: None,
        },
        Arc::new(|_| None),
    ));
    if signed_in {
        credentials
            .set(&CredentialRef::new("FTAI_USER_TOKEN").unwrap(), "t1")
            .await
            .unwrap();
    }
    app.context().provide(CREDENTIALS, credentials).unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.to_path_buf(),
        agents_home: home.join("agents"),
        default_cwd: home.to_path_buf(),
        http: ftai_llm::http_client().unwrap(),
    }))
    .unwrap();
    app.register(ftai_plugin_network::plugin()).unwrap();
    app.register(ftai_plugin_ftai_account::plugin()).unwrap();
    app.register(ftai_plugin_host::plugin()).unwrap();
    let rows = [
        ("agent", Value::Null),
        (
            "network",
            json!({ "configPath": home.join("fetch-proxy.json") }),
        ),
        (
            "ftai-account",
            json!({ "home": home, "accountBaseUrl": url, "ftaiBaseUrl": url }),
        ),
        (
            "ts-plugins",
            json!({ "node": "node", "runner": runner, "plugins": [{ "name": PLUGIN, "entry": entry }] }),
        ),
    ];
    app.compose(&rows).unwrap();
    for (name, _) in &rows {
        // 账号插件等出网插件绑好端口才起，刚组合时可能还报 Waiting
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let status = app.settled(name).await.unwrap();
            if status != PluginStatus::Waiting || tokio::time::Instant::now() >= deadline {
                assert_eq!(status, PluginStatus::Active, "{name}");
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    let plugins = app.context().get(TS_PLUGINS).unwrap();
    tokio::time::timeout(Duration::from_secs(20), plugins.activated(1))
        .await
        .expect("ts plugins did not activate");
    Some((app, remote))
}

/// 宿主协议的一条连接（同桌面端）：往 `send` 写请求帧，从返回的接收端按到达顺序读答复与流式的每一条。
fn connect(
    remote: Arc<Remote>,
) -> (
    tokio::sync::mpsc::UnboundedSender<String>,
    tokio::sync::mpsc::UnboundedReceiver<String>,
) {
    let (send, incoming) = tokio::sync::mpsc::unbounded_channel::<String>();
    let (outgoing, frames) = tokio::sync::mpsc::unbounded_channel::<String>();
    let incoming = Box::pin(futures::stream::unfold(
        incoming,
        |mut incoming| async move { incoming.recv().await.map(|frame| (frame, incoming)) },
    ));
    tokio::spawn(ftai_remote::serve_connection(remote, incoming, outgoing));
    (send, frames)
}

/// 放行探针，等它写下四次的结果。
async fn probe_results(home: &Path) -> Vec<Value> {
    std::fs::write(home.join("go"), "").unwrap();
    tokio::time::timeout(Duration::from_secs(90), async {
        loop {
            if let Some(results) = std::fs::read(home.join("result.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Vec<Value>>(&bytes).ok())
            {
                return results;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("the probe did not finish")
}

/// 桌面端依次答「拒绝」「仅允许本次」「始终允许」：拒绝报 `ftshare/not-allowed`，后两次拿到令牌；「始终允许」按插件 × 用户记下，
/// 第四次不再问。四次只换一次令牌。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_desktop_answers_and_always_is_remembered_for_the_user() {
    let home = tempfile::tempdir().unwrap();
    let account = Account::default();
    let url = start_account(account.clone()).await;
    let Some((_app, remote)) = start(home.path(), &url, true, false).await else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let (send, mut frames) = connect(remote);
    send.send(json!({ "id": 1, "method": "tsPlugins.grantRequests", "params": null }).to_string())
        .unwrap();
    let first: Value = serde_json::from_str(&frames.recv().await.unwrap()).unwrap();
    assert_eq!(first, json!({ "id": 1, "item": [] }));
    let seen: Arc<Mutex<Vec<Value>>> = Arc::default();
    let recorder = seen.clone();
    tokio::spawn(async move {
        let mut answers = ["deny", "once", "always"].into_iter();
        let mut next_id = 2;
        while let Some(frame) = frames.recv().await {
            let frame: Value = serde_json::from_str(&frame).unwrap();
            let Some(request) = frame["item"].as_array().and_then(|items| items.first()) else {
                continue;
            };
            let Some(answer) = answers.next() else {
                continue;
            };
            recorder.lock().unwrap().push(request.clone());
            send.send(
                json!({
                    "id": next_id,
                    "method": "tsPlugins.answerGrantRequest",
                    "params": { "id": request["id"], "answer": answer },
                })
                .to_string(),
            )
            .unwrap();
            next_id += 1;
        }
    });
    let results = probe_results(home.path()).await;
    assert_eq!(results[0]["code"], "ftshare/not-allowed", "{results:?}");
    for result in &results[1..] {
        assert_eq!(result["ok"]["token"], "ft-1", "{results:?}");
        assert!(result["ok"]["expiresAt"].as_u64().unwrap() > 0);
    }
    let seen = seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 3, "{seen:?}");
    for request in &seen {
        assert_eq!(request["plugin"], PLUGIN);
        assert_eq!(request["capability"], "ftshare.token");
        assert!(request.get("sessionId").is_none());
    }
    let trust: Value =
        serde_json::from_slice(&std::fs::read(home.path().join("plugins/trust.json")).unwrap())
            .unwrap();
    assert_eq!(
        trust["grants"],
        json!([{ "plugin": PLUGIN, "capability": "ftshare.token", "user": "u1" }])
    );
    assert_eq!(account.exchanges.load(Ordering::SeqCst), 1);
}

/// 插件同时取四次令牌、几条请求一起排着时，桌面端只答第一条「始终允许」：其余几条按刚记下的授权一并放行，不再弹给用户，
/// 也不等到超时被拒。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn always_also_lets_the_queued_requests_through() {
    let home = tempfile::tempdir().unwrap();
    let account = Account::default();
    let url = start_account(account.clone()).await;
    let Some((_app, remote)) = start(home.path(), &url, true, true).await else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let (send, mut frames) = connect(remote);
    send.send(json!({ "id": 1, "method": "tsPlugins.grantRequests", "params": null }).to_string())
        .unwrap();
    let first: Value = serde_json::from_str(&frames.recv().await.unwrap()).unwrap();
    assert_eq!(first, json!({ "id": 1, "item": [] }));
    let last: Arc<Mutex<Option<Value>>> = Arc::default();
    let recorder = last.clone();
    tokio::spawn(async move {
        let mut answered = false;
        while let Some(frame) = frames.recv().await {
            let frame: Value = serde_json::from_str(&frame).unwrap();
            let Some(items) = frame["item"].as_array() else {
                continue;
            };
            *recorder.lock().unwrap() = Some(frame["item"].clone());
            if answered || items.is_empty() {
                continue;
            }
            answered = true;
            send.send(
                json!({
                    "id": 2,
                    "method": "tsPlugins.answerGrantRequest",
                    "params": { "id": items[0]["id"], "answer": "always" },
                })
                .to_string(),
            )
            .unwrap();
        }
    });
    let results = probe_results(home.path()).await;
    assert_eq!(results.len(), 4, "{results:?}");
    for result in &results {
        assert!(result["ok"]["token"].is_string(), "{results:?}");
    }
    assert_eq!(*last.lock().unwrap(), Some(json!([])));
}

/// 没有桌面端在等授权请求时直接 `ftshare/not-allowed`，不换令牌；没登录时 `ftshare/signed-out`，不问用户。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn without_a_desktop_or_a_login_there_is_no_token() {
    let home = tempfile::tempdir().unwrap();
    let account = Account::default();
    let url = start_account(account.clone()).await;
    let Some((app, _remote)) = start(home.path(), &url, true, false).await else {
        eprintln!("skipped: build @ftai/plugin-runtime and put node on PATH");
        return;
    };
    let results = probe_results(home.path()).await;
    assert!(
        results
            .iter()
            .all(|result| result["code"] == "ftshare/not-allowed"),
        "{results:?}"
    );
    assert_eq!(account.exchanges.load(Ordering::SeqCst), 0);
    drop(app);

    let home = tempfile::tempdir().unwrap();
    let Some((_app, remote)) = start(home.path(), &url, false, false).await else {
        return;
    };
    // 桌面端在等，但没登录：不弹请求
    let (send, mut frames) = connect(remote);
    send.send(json!({ "id": 1, "method": "tsPlugins.grantRequests", "params": null }).to_string())
        .unwrap();
    frames.recv().await.unwrap();
    let results = probe_results(home.path()).await;
    assert!(
        results
            .iter()
            .all(|result| result["code"] == "ftshare/signed-out"),
        "{results:?}"
    );
    assert!(
        frames.try_recv().is_err(),
        "no request should reach the desktop"
    );
}
