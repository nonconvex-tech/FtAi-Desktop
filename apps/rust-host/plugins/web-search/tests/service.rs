//! 服务层（由 0.12 的 `service.test.ts` 翻译，资格改为按登录态）：真的 Agent 核心、账号与出网插件，FTAI 服务端是本机的假服务器。
//! 查询经账号插件发出；已登录且开关开着时 web_search 可见，与模型路由无关；登出后下一步收起；令牌被拒时重新校验，失效就收起；
//! 开关记进日志、重复设置不追加；子 agent 按自己日志里的开关（分叉来的带着父会话的记录）。
//!
//! 没有翻译的：「换模型时立即调整」与「预设里本来就没有 web_search」——这里每一步组装之前现算，不跟着变化调整；收起不在的工具
//! 不会失败。

mod common;

use std::path::PathBuf;
use std::sync::Arc;

use common::{Reply, Request, Server};
use ftai_agent::engine::Engine;
use ftai_agent::registry::ToolResult;
use ftai_agent::registry::{Assemble, ToolRegistry};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{AgentRef, PreAssemble, PreAssemblePoint, ToolExecution};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_credentials_keyring::{CREDENTIALS, CredentialProvider, CredentialRef};
use ftai_plugin_ftai_account::FTAI_ACCOUNT;
use ftai_plugin_web_search::WEB_SEARCH_RECORD;
use ftai_remote::{REMOTE, Remote};
use ftai_session::{Event, Header, SessionStore, now_millis};
use serde_json::{Value, json};

struct Harness {
    _dir: tempfile::TempDir,
    home: PathBuf,
    app: App,
    engine: Arc<Engine>,
    registry: Arc<ToolRegistry>,
    remote: Arc<Remote>,
    credentials: Arc<dyn CredentialProvider>,
    server: Server,
}

/// 正常的 FTAI 服务端：令牌有效，搜索返回一条结果。`user_status`、`search_status` 不是 200 时按该状态码拒绝。
fn ftai_server(user_status: u16, search_status: u16) -> impl Fn(&Request) -> Reply + Send + Sync {
    move |request: &Request| match request.target.as_str() {
        "/api/v1/user/current" if user_status != 200 => Reply::text(user_status, ""),
        "/api/v1/user/current" => Reply::json(
            200,
            json!({ "code": 0, "data": { "id": "u1", "name": "u1", "email": "", "context": { "active_company_id": null } } }),
        ),
        "/api/v1/llm/web_search" if search_status != 200 => Reply::text(search_status, ""),
        "/api/v1/llm/web_search" => Reply::json(
            200,
            json!({ "results": [{ "title": "A", "site_name": "", "url": "https://a.example", "content": "text" }] }),
        ),
        _ => Reply::text(404, ""),
    }
}

/// `signed_in`：启动前存好登录令牌（账号插件启动时校验后登录），否则未登录启动。
async fn harness(signed_in: bool) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let home = std::fs::canonicalize(dir.path()).unwrap();
    let server = Server::start(ftai_server(200, 200)).await;
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    let credentials: Arc<dyn CredentialProvider> = Arc::new(FileProvider::new(
        app.context().clone(),
        FileConfig {
            home: home.clone(),
            path: None,
        },
        Arc::new(|_| None),
    ));
    app.context()
        .provide(CREDENTIALS, credentials.clone())
        .unwrap();
    if signed_in {
        credentials
            .set(&CredentialRef::new("FTAI_USER_TOKEN").unwrap(), "t1")
            .await
            .unwrap();
    }
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.clone(),
        agents_home: home.join("agents-home"),
        default_cwd: home.clone(),
        http: reqwest::Client::new(),
    }))
    .unwrap();
    app.register(ftai_plugin_network::plugin()).unwrap();
    app.register(ftai_plugin_ftai_account::plugin()).unwrap();
    app.register(ftai_plugin_web_search::plugin()).unwrap();
    app.compose(&[
        ("agent", Value::Null),
        (
            "network",
            json!({ "configPath": home.join("fetch-proxy.json") }),
        ),
        (
            "ftai-account",
            json!({ "home": home, "accountBaseUrl": server.url, "ftaiBaseUrl": server.url }),
        ),
        ("web-search", json!({})),
    ])
    .unwrap();
    for plugin in ["agent", "network", "ftai-account", "web-search"] {
        assert_eq!(
            app.settled(plugin).await.unwrap(),
            PluginStatus::Active,
            "{plugin}"
        );
    }
    let engine = app.context().get(ENGINE).unwrap();
    let registry = engine.registry().clone();
    Harness {
        _dir: dir,
        home,
        app,
        engine,
        registry,
        remote,
        credentials,
        server,
    }
}

impl Harness {
    /// 写一个会话：可选的模型路由；`subagent` 给出时是子 agent，委派时记下了这条路由；`enabled` 给出时日志里带一条开关记录
    /// （子 agent 的这条代表分叉时继承来的父会话记录）。
    fn session(
        &self,
        id: &str,
        provider: Option<&str>,
        subagent: Option<&str>,
        enabled: Option<bool>,
    ) {
        let store = SessionStore::new(&self.home);
        let cwd = self.home.to_string_lossy().into_owned();
        let mut header = Header::new(id, now_millis(), Some(&cwd));
        let mut events = Vec::new();
        if let Some(enabled) = enabled {
            events.push(Event::new(WEB_SEARCH_RECORD, json!({ "enabled": enabled })));
        }
        if let Some(route) = subagent {
            header.origin = Some("subagent".into());
            header.parent_session = Some("parent".into());
            header.delegation_depth = 1;
            events.push(Event::new(
                "subagent/descriptor",
                json!({ "version": 1, "mode": "continuable", "provider": "spawn", "label": "x", "agentProvider": route, "agentModel": "m" }),
            ));
        }
        if let Some(provider) = provider {
            events.push(Event::new(
                "model/selection",
                json!({ "provider": provider, "model": "m" }),
            ));
        }
        // 会话文件在第一次追加时才写出
        events.push(Event::new("session/title", json!({ "title": id })));
        let mut writer = store.create_writer(header).unwrap();
        writer.append(events).unwrap();
    }

    /// 跑一次组装之前的点，返回这一步看得到的工具名。
    async fn step(&self, id: &str) -> Vec<String> {
        self.app
            .context()
            .emit::<PreAssemblePoint>(PreAssemble {
                agent: AgentRef {
                    id: id.into(),
                    cwd: None,
                },
                turn: 1,
                step: 1,
            })
            .await;
        self.registry
            .view(id)
            .into_iter()
            .map(|tool| tool.schema.name)
            .collect()
    }

    async fn sees_web_search(&self, id: &str) -> bool {
        self.step(id).await.contains(&"web_search".to_owned())
    }

    /// 以这个 agent 的身份执行一次 web_search。
    async fn search(&self, id: &str) -> ToolResult {
        let tool = self
            .registry
            .view(id)
            .into_iter()
            .find(|tool| tool.schema.name == "web_search")
            .unwrap();
        tool.executor
            .execute(
                ToolExecution {
                    root_call_id: None,
                    token: "t".into(),
                    call_id: "c".into(),
                    name: "web_search".into(),
                    arguments: json!({ "queries": ["deepseek"] }).to_string(),
                    agent: AgentRef {
                        id: id.into(),
                        cwd: None,
                    },
                    model: None,
                },
                self.home.clone(),
            )
            .await
    }

    fn signed_in_user(&self) -> Option<String> {
        self.app
            .context()
            .get(FTAI_ACCOUNT)
            .unwrap()
            .current_user_id()
    }

    async fn set_enabled(&self, id: &str, enabled: bool) -> Result<Value, Value> {
        call(
            &self.remote,
            "ftaiWebSearch.setEnabled",
            json!({ "sessionId": id, "enabled": enabled }),
        )
        .await
    }

    fn records(&self, id: &str) -> Vec<Value> {
        self.engine
            .session(id)
            .unwrap()
            .unwrap()
            .events_json()
            .into_iter()
            .filter(|event| event["type"] == WEB_SEARCH_RECORD)
            .map(|event| event["data"].clone())
            .collect()
    }
}

/// 经宿主协议调用一次。
async fn call(remote: &Arc<Remote>, method: &str, params: Value) -> Result<Value, Value> {
    use tokio::sync::mpsc;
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
    let (to_host, incoming) = mpsc::unbounded_channel();
    let (outgoing, mut from_host) = mpsc::unbounded_channel();
    tokio::spawn(ftai_remote::serve_connection(
        remote.clone(),
        Lines(incoming),
        outgoing,
    ));
    to_host
        .send(json!({ "id": 1, "method": method, "params": params }).to_string())
        .unwrap();
    let frame: Value = serde_json::from_str(&from_host.recv().await.unwrap()).unwrap();
    match frame.get("error") {
        Some(error) => Err(error.clone()),
        None => Ok(frame["result"].clone()),
    }
}

#[tokio::test]
async fn queries_go_through_the_account_plugin_and_come_back_as_sources() {
    let h = harness(true).await;
    let tool = h
        .registry
        .view("s1")
        .into_iter()
        .find(|tool| tool.schema.name == "web_search")
        .unwrap();
    assert!(tool.executor.concurrency_safe("{}"));
    let result = h.search("s1").await;
    assert!(!result.is_error, "{}", result.text());
    assert_eq!(
        result.meta.unwrap()["sources"],
        json!([{ "url": "https://a.example", "title": "A", "snippet": "text" }])
    );
    let request = h
        .server
        .requests
        .lock()
        .unwrap()
        .iter()
        .find(|request| request.target == "/api/v1/llm/web_search")
        .cloned()
        .unwrap();
    assert_eq!(request.headers["authorization"], "Bearer t1");
    assert_eq!(
        serde_json::from_str::<Value>(&request.body).unwrap(),
        json!({ "query": "deepseek", "limit": 10 })
    );
}

/// FTAI、托管扩展路由、第三方模型与还没选模型的会话 × 已登录/未登录 × 开关开/关：只看登录态与开关，与路由无关。
#[tokio::test]
async fn every_route_sees_web_search_when_signed_in_with_the_switch_on() {
    let routes = [Some("ftai"), Some("managed-ext"), Some("my-openai"), None];
    for signed_in in [true, false] {
        let h = harness(signed_in).await;
        for route in routes {
            for enabled in [None, Some(true), Some(false)] {
                let id = format!("s-{}-{enabled:?}", route.unwrap_or("new"));
                h.session(&id, route, None, enabled);
                let expected = signed_in && enabled != Some(false);
                assert_eq!(
                    h.sees_web_search(&id).await,
                    expected,
                    "signed in {signed_in}, route {route:?}, switch {enabled:?}"
                );
            }
        }
    }
}

#[tokio::test]
async fn the_switch_is_recorded_hides_and_shows_and_repeats_append_nothing() {
    let h = harness(true).await;
    h.session("s-1", Some("managed-ext"), None, None);
    assert!(h.sees_web_search("s-1").await);
    h.set_enabled("s-1", false).await.unwrap();
    assert_eq!(h.records("s-1"), [json!({ "enabled": false })]);
    assert!(!h.sees_web_search("s-1").await);
    h.set_enabled("s-1", false).await.unwrap();
    assert_eq!(h.records("s-1").len(), 1);
    h.set_enabled("s-1", true).await.unwrap();
    assert!(h.sees_web_search("s-1").await);
    assert_eq!(
        h.set_enabled("missing", true).await.unwrap_err()["code"],
        "ftai-web-search/not-live"
    );
}

/// 子 agent 不看委派来的路由，按登录态与自己日志里的开关：分叉带着父会话关掉的记录时也关着。
#[tokio::test]
async fn a_subagent_follows_the_sign_in_and_the_switch_it_inherited() {
    let h = harness(true).await;
    h.session("child-ftai", None, Some("ftai"), None);
    h.session("child-proxy", None, Some("managed-ext"), None);
    h.session("child-other", None, Some("my-openai"), None);
    h.session("child-forked-off", None, Some("managed-ext"), Some(false));
    assert!(h.sees_web_search("child-ftai").await);
    assert!(h.sees_web_search("child-proxy").await);
    assert!(h.sees_web_search("child-other").await);
    assert!(!h.sees_web_search("child-forked-off").await);

    let h = harness(false).await;
    h.session("child-ftai", None, Some("ftai"), None);
    h.session("child-proxy", None, Some("managed-ext"), None);
    assert!(!h.sees_web_search("child-ftai").await);
    assert!(!h.sees_web_search("child-proxy").await);
}

/// 登出后下一步收起，重新登录后下一步放开。
#[tokio::test]
async fn signing_out_hides_web_search_from_the_next_step_and_signing_in_brings_it_back() {
    let h = harness(true).await;
    h.session("s-1", Some("managed-ext"), None, None);
    assert!(h.sees_web_search("s-1").await);
    let account = h.app.context().get(FTAI_ACCOUNT).unwrap();
    account.sign_out().await.unwrap();
    assert!(!h.sees_web_search("s-1").await);
    h.credentials
        .set(&CredentialRef::new("FTAI_USER_TOKEN").unwrap(), "t2")
        .await
        .unwrap();
    account.reload().await.unwrap();
    assert!(h.sees_web_search("s-1").await);
}

/// 令牌过期：搜索被拒后账号插件重新校验，确认失效就退出；这次调用交回稳定的认证失败，下一步看不到工具。
#[tokio::test]
async fn an_expired_token_fails_the_search_clearly_and_hides_web_search_from_the_next_step() {
    let h = harness(true).await;
    h.session("s-1", Some("my-openai"), None, None);
    assert!(h.sees_web_search("s-1").await);
    h.server.respond(ftai_server(401, 401));
    let result = h.search("s-1").await;
    assert!(result.is_error);
    assert_eq!(
        result.text(),
        "Error: web search authentication failed; please sign in to FtAi again"
    );
    assert_eq!(
        result.error.unwrap().code,
        "WEB_PROVIDER_CREDENTIAL_MISSING"
    );
    assert_eq!(h.signed_in_user(), None);
    assert!(!h.sees_web_search("s-1").await);
}

/// 只有搜索接口拒绝、令牌本身仍有效：照旧登录着、照旧可见，这次调用同样交回认证失败。
#[tokio::test]
async fn a_search_only_rejection_keeps_the_sign_in_and_the_tool() {
    let h = harness(true).await;
    h.session("s-1", Some("managed-ext"), None, None);
    h.server.respond(ftai_server(200, 401));
    let result = h.search("s-1").await;
    assert_eq!(
        result.error.unwrap().code,
        "WEB_PROVIDER_CREDENTIAL_MISSING"
    );
    assert_eq!(h.signed_in_user().as_deref(), Some("u1"));
    assert!(h.sees_web_search("s-1").await);
}

#[tokio::test]
async fn the_guidance_appears_with_the_tool_and_mentions_web_fetch_only_when_it_is_there() {
    let h = harness(true).await;
    let tools = h.registry.view("s1");
    let prompt_with = |tools: &[ftai_agent::registry::Tool],
                       deferred: &[ftai_agent::registry::Tool]| {
        h.registry.system_prompt(&Assemble {
            session_id: "s1",
            cwd: &h.home,
            events: &[],
            tools,
            deferred,
        })
    };
    let prompt = |tools: &[ftai_agent::registry::Tool]| prompt_with(tools, &[]);
    let search: Vec<_> = tools
        .iter()
        .filter(|tool| tool.schema.name == "web_search")
        .cloned()
        .collect();
    let without_fetch = prompt(&search);
    assert!(without_fetch.contains("Use the returned source snippets when available"));
    assert!(!without_fetch.contains("browser_open"));

    let mut browser = search[0].clone();
    browser.schema.name = "browser_open".into();
    let mut with_browser = search.clone();
    with_browser.push(browser.clone());
    let browser_prompt = prompt(&with_browser);
    assert!(browser_prompt.contains("browser_open"));
    assert!(!browser_prompt.contains("web_fetch"));
    // 延迟清单中的 browser_open 同样触发浏览器提示
    assert!(prompt_with(&search, &[browser]).contains("browser_open"));

    let mut with_fetch = search.clone();
    let mut fetch = search[0].clone();
    fetch.schema.name = "web_fetch".into();
    with_fetch.push(fetch);
    assert!(prompt(&with_fetch).contains("pass its URL to web_fetch"));
    assert!(!prompt(&[]).contains("web_search"));
}
