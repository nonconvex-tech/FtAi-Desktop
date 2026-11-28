//! 服务层（由 0.12 的 `service.test.ts` 翻译）：真的 Agent 核心、出网与凭据（文件提供方），账号插件对着本机的假服务器；经宿主
//! 协议调用。勾选记进日志；没有可见的源时工具都收起、提示词段为空；能实时查询的源才放开 data_query；设置页停用后下一步就收起；
//! 仅内部可见的源只对内部用户出现；工具按会话可见的源执行；卸载时连凭据一起清。
//!
//! 没有翻译的：「子 agent 跟随父会话的勾选」——要读会话头，等 Agent 核心公开（见 lib.rs 的说明）。

mod common;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use common::{Reply, Request, Server, integrity, npm_tarball};
use ftai_agent::engine::Engine;
use ftai_agent::registry::{Assemble, ToolRegistry};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::npm::{NPM_REGISTRY, NpmRegistry};
use ftai_ext::{AgentRef, PreAssemble, PreAssemblePoint, ToolExecution};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_credentials_keyring::{CREDENTIALS, CredentialProvider, CredentialRef};
use ftai_plugin_data_sources::{FTAI_DATA_SOURCES, SELECTION_RECORD};
use ftai_remote::{REMOTE, Remote, serve_connection};
use ftai_session::{Event, Header, SessionStore, now_millis};
use serde_json::{Value, json};
use tokio::sync::mpsc;

const ALL_TOOLS: [&str; 4] = ["data_list", "data_search", "data_read", "data_query"];

fn catalog() -> Value {
    json!({
        "formatVersion": 1,
        "roots": [
            { "kind": "category", "id": "stock", "title": "股票数据", "children": [{ "kind": "item", "id": "stock/kline", "title": "K线", "itemKind": "interface", "docPath": "docs/kline.md" }] },
            { "kind": "category", "id": "macro", "title": "宏观", "children": [{ "kind": "item", "id": "macro/gdp", "title": "GDP", "itemKind": "interface", "docPath": "docs/gdp.md" }] },
        ],
    })
}

fn write_package(root: &Path, id: &str, extra: Value) {
    let dir = root.join("data-sources").join(id);
    std::fs::create_dir_all(dir.join("docs")).unwrap();
    let mut manifest = json!({ "protocolVersion": 1, "id": id, "version": "1.0.0", "locales": { "zh-CN": { "name": format!("源{id}"), "description": "说明" } } });
    for (key, value) in extra.as_object().unwrap() {
        manifest[key] = value.clone();
    }
    std::fs::write(dir.join("manifest.json"), manifest.to_string()).unwrap();
    std::fs::write(dir.join("catalog.json"), catalog().to_string()).unwrap();
    std::fs::write(dir.join("docs/kline.md"), "# K线文档").unwrap();
    std::fs::write(dir.join("docs/gdp.md"), "# GDP").unwrap();
}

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
    home: PathBuf,
    app: App,
    engine: Arc<Engine>,
    registry: Arc<ToolRegistry>,
    credentials: Arc<dyn CredentialProvider>,
    to_host: mpsc::UnboundedSender<String>,
    from_host: mpsc::UnboundedReceiver<String>,
    next_id: u64,
    _server: Server,
}

#[derive(Default)]
struct Options {
    /// 未登录状态（不写入 `FTAI_USER_TOKEN`）。
    signed_out: bool,
    /// 登录的是内部用户。
    internal: bool,
    /// 服务端的数据源市场目录；没有时那个接口 404。
    market: Option<Value>,
    /// 假 npm 源上的包：（路径，压缩包）。
    tarballs: Vec<(String, Vec<u8>)>,
    /// 显式开启账号埋点（默认关闭，避免 debug 单测发出无关请求）。
    tracking_enabled: bool,
}

/// 测试里的下载源：指向本机的假服务器。
struct FixedRegistry(String);

impl NpmRegistry for FixedRegistry {
    fn url(&self) -> String {
        self.0.clone()
    }
}

async fn harness(options: Options) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let home = std::fs::canonicalize(dir.path()).unwrap();
    write_package(&home, "plain", json!({}));
    write_package(
        &home,
        "live",
        json!({ "query": { "provider": { "type": "http", "baseUrl": "http://127.0.0.1:1" } } }),
    );
    let company = if options.internal {
        json!("0")
    } else {
        json!(null)
    };
    let market = options.market;
    let tarballs = options.tarballs;
    let server = Server::start(move |request: &Request| match request.target.as_str() {
        "/api/v1/user/current" => Reply::text(
            "application/json",
            &json!({ "code": 0, "data": { "id": "u1", "name": "u1", "email": "", "context": { "active_company_id": company } } }).to_string(),
        ),
        "/api/v1/event" => Reply::text("application/json", "{}"),
        target if target.starts_with("/api/v1/desktop/data-source-market?") => match &market {
            Some(market) => Reply::text("application/json", &market.to_string()),
            None => Reply::new(404),
        },
        target => match tarballs.iter().find(|(path, _)| path == target) {
            Some((_, bytes)) => Reply::new(200).body(bytes),
            None => Reply::new(404),
        },
    })
    .await;

    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    app.context()
        .provide(
            NPM_REGISTRY,
            Arc::new(FixedRegistry(server.url.clone())) as Arc<dyn NpmRegistry>,
        )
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
    if !options.signed_out {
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
    app.register(ftai_plugin_data_sources::plugin()).unwrap();
    app.compose(&[
        ("agent", Value::Null),
        (
            "network",
            json!({ "configPath": home.join("fetch-proxy.json") }),
        ),
        (
            "ftai-account",
            json!({
                "home": home,
                "accountBaseUrl": server.url,
                "ftaiBaseUrl": server.url,
                "appVersion": "0.14.13",
                "trackingEnabled": options.tracking_enabled,
            }),
        ),
        (
            "data-sources",
            json!({
                "ftaiHome": home,
                "statePath": home.join("host").join("data-sources.json"),
            }),
        ),
    ])
    .unwrap();
    for plugin in ["agent", "network", "ftai-account", "data-sources"] {
        assert_eq!(
            app.settled(plugin).await.unwrap(),
            PluginStatus::Active,
            "{plugin}"
        );
    }
    let engine = app.context().get(ENGINE).unwrap();
    let registry = engine.registry().clone();
    let (to_host, incoming) = mpsc::unbounded_channel();
    let (outgoing, from_host) = mpsc::unbounded_channel();
    tokio::spawn(serve_connection(remote, Lines(incoming), outgoing));
    Harness {
        _dir: dir,
        home,
        app,
        engine,
        registry,
        credentials,
        to_host,
        from_host,
        next_id: 1,
        _server: server,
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

    /// 建一个会话（文件在第一次追加时才写出，先记一条标题）。
    fn session(&self, id: &str) {
        let store = SessionStore::new(&self.home);
        let cwd = self.home.to_string_lossy().into_owned();
        let mut writer = store
            .create_writer(Header::new(id, now_millis(), Some(&cwd)))
            .unwrap();
        writer
            .append(vec![Event::new("session/title", json!({ "title": id }))])
            .unwrap();
    }

    async fn select(&mut self, id: &str, selections: Value) -> Result<Value, Value> {
        self.call(
            "ftaiDataSources.setSelections",
            json!({ "sessionId": id, "selections": selections }),
        )
        .await
    }

    /// 跑一次组装之前的点，返回这一步收起的数据工具与提示词。
    async fn step(&self, id: &str) -> (Vec<&'static str>, String) {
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
        let tools = self.registry.view(id);
        let denied = ALL_TOOLS
            .into_iter()
            .filter(|name| !tools.iter().any(|tool| tool.schema.name == *name))
            .collect();
        let prompt = self.registry.system_prompt(&Assemble {
            session_id: id,
            cwd: &self.home,
            events: &[],
            tools: &tools,
            deferred: &[],
        });
        (denied, prompt)
    }

    fn records(&self, id: &str) -> Vec<Value> {
        self.engine
            .session(id)
            .unwrap()
            .unwrap()
            .events_json()
            .into_iter()
            .filter(|event| event["type"] == SELECTION_RECORD)
            .map(|event| event["data"]["selections"].clone())
            .collect()
    }

    async fn execute(
        &self,
        id: &str,
        name: &str,
        mut args: Value,
    ) -> ftai_agent::registry::ToolResult {
        args["display_title"] = "动作".into();
        let tool = self
            .registry
            .view("any")
            .into_iter()
            .find(|tool| tool.schema.name == name)
            .unwrap();
        tool.executor
            .execute(
                ToolExecution {
                    root_call_id: None,
                    token: "t".into(),
                    call_id: "c1".into(),
                    name: name.into(),
                    arguments: args.to_string(),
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
}

#[tokio::test]
async fn tools_and_the_section_follow_the_selection() {
    let mut h = harness(Options::default()).await;
    h.session("s1");
    let (denied, prompt) = h.step("s1").await;
    assert_eq!(denied, ALL_TOOLS);
    assert!(!prompt.contains("## Data Sources"));

    h.select("s1", json!([{ "sourceId": "plain" }]))
        .await
        .unwrap();
    let (denied, prompt) = h.step("s1").await;
    assert_eq!(denied, ["data_query"]);
    assert!(prompt.contains("### 源plain (source_id: `plain`)"));
    assert_eq!(h.records("s1"), [json!([{ "sourceId": "plain" }])]);

    h.select(
        "s1",
        json!([{ "sourceId": "plain" }, { "sourceId": "live", "categoryIds": ["stock"] }]),
    )
    .await
    .unwrap();
    let (denied, prompt) = h.step("s1").await;
    assert!(denied.is_empty());
    assert!(prompt.contains("supports live queries via `data_query`"));
    // live 只勾了股票：它那一节不列宏观
    assert!(!prompt.split("### 源live").nth(1).unwrap().contains("宏观"));

    h.select("s1", json!([])).await.unwrap();
    assert_eq!(h.step("s1").await.0, ALL_TOOLS);
}

#[tokio::test]
async fn the_same_selection_is_not_rewritten_bad_entries_are_dropped_and_missing_sessions_are_not_live()
 {
    let mut h = harness(Options::default()).await;
    h.session("s1");
    h.select("s1", json!([{ "sourceId": "plain" }]))
        .await
        .unwrap();
    h.select("s1", json!([{ "sourceId": "plain" }]))
        .await
        .unwrap();
    assert_eq!(h.records("s1").len(), 1);
    h.select(
        "s1",
        json!([{ "sourceId": "../x" }, { "sourceId": "plain" }, { "sourceId": "plain", "categoryIds": ["stock"] }]),
    )
    .await
    .unwrap();
    assert_eq!(h.records("s1").len(), 1);
    assert_eq!(
        h.select("ghost", json!([])).await.unwrap_err()["code"],
        "ftai-data-sources/not-live"
    );
}

#[tokio::test]
async fn disabling_a_source_or_category_on_the_settings_page_applies_from_the_next_step() {
    let mut h = harness(Options::default()).await;
    h.session("s1");
    h.select("s1", json!([{ "sourceId": "live" }]))
        .await
        .unwrap();
    h.call(
        "ftaiDataSources.setCategoryEnabled",
        json!({ "sourceId": "live", "categoryId": "macro", "enabled": false }),
    )
    .await
    .unwrap();
    let (_, prompt) = h.step("s1").await;
    assert!(!prompt.contains("宏观"));
    assert!(prompt.contains("股票数据"));
    h.call(
        "ftaiDataSources.setSourceEnabled",
        json!({ "sourceId": "live", "enabled": false }),
    )
    .await
    .unwrap();
    assert_eq!(h.step("s1").await.0, ALL_TOOLS);
    assert_eq!(
        h.call("ftaiDataSources.enablementMap", Value::Null)
            .await
            .unwrap(),
        json!({ "live": { "enabled": false, "disabledCategoryIds": ["macro"] } })
    );
}

#[tokio::test]
async fn internal_sources_appear_only_for_internal_users() {
    for internal in [false, true] {
        let mut h = harness(Options {
            internal,
            ..Options::default()
        })
        .await;
        write_package(&h.home, "secret", json!({ "visibility": "internal" }));
        h.session("s1");
        h.select("s1", json!([{ "sourceId": "secret" }]))
            .await
            .unwrap();
        let expected: &[&str] = if internal {
            &["data_query"]
        } else {
            &ALL_TOOLS
        };
        assert_eq!(h.step("s1").await.0, expected, "internal {internal}");
    }
}

#[tokio::test]
async fn data_list_and_data_read_answer_from_the_visible_sources() {
    let mut h = harness(Options::default()).await;
    h.session("s1");
    h.select(
        "s1",
        json!([{ "sourceId": "plain", "categoryIds": ["stock"] }]),
    )
    .await
    .unwrap();
    let listed = h.execute("s1", "data_list", json!({})).await;
    assert_eq!(
        serde_json::from_str::<Value>(&listed.text()).unwrap(),
        json!({
            "sources": [{ "source_id": "plain", "name": "源plain", "description": "说明", "nodes": [{ "kind": "category", "id": "stock", "title": "股票数据", "item_count": 1, "queryable_count": 0 }] }],
            "warnings": [],
        })
    );
    let read = h
        .execute(
            "s1",
            "data_read",
            json!({ "source_id": "plain", "node_id": "stock/kline" }),
        )
        .await;
    let value: Value = serde_json::from_str(&read.text()).unwrap();
    assert_eq!(
        (
            value["title"].clone(),
            value["doc"].clone(),
            value["doc_truncated"].clone(),
            value["warnings"].clone()
        ),
        (json!("K线"), json!("# K线文档"), json!(false), json!([]))
    );
    assert_eq!(read.meta, Some(json!({ "display": "# K线文档" })));
    for (name, args, expected) in [
        (
            "data_read",
            json!({ "source_id": "plain", "node_id": "macro/gdp" }),
            "not found in data source `plain`",
        ),
        (
            "data_list",
            json!({ "source_id": "live" }),
            "is not enabled for this session",
        ),
        (
            "data_list",
            json!({ "category_id": "stock" }),
            "category_id requires source_id",
        ),
    ] {
        let result = h.execute("s1", name, args).await;
        assert!(result.is_error && result.error.is_none());
        assert!(result.text().contains(expected), "{}", result.text());
    }
}

#[tokio::test]
async fn listing_and_uninstalling_clear_the_credentials_too() {
    let mut h = harness(Options::default()).await;
    let ids = |list: Value| -> Vec<String> {
        list.as_array()
            .unwrap()
            .iter()
            .map(|source| source["id"].as_str().unwrap().to_owned())
            .collect()
    };
    assert_eq!(
        ids(h.call("ftaiDataSources.list", Value::Null).await.unwrap()),
        ["live", "plain"]
    );
    h.call(
        "ftaiDataSources.setCredentials",
        json!({ "sourceId": "plain", "values": { "token": "t" } }),
    )
    .await
    .unwrap();
    assert_eq!(
        h.call(
            "ftaiDataSources.credentialStatus",
            json!({ "sourceId": "plain" })
        )
        .await
        .unwrap(),
        json!({ "sourceId": "plain", "configuredFields": ["token"] })
    );
    h.call(
        "ftaiDataSources.uninstallPackage",
        json!({ "sourceId": "plain" }),
    )
    .await
    .unwrap();
    assert!(
        h.credentials
            .list_records()
            .await
            .unwrap()
            .iter()
            .all(|record| !record.key.as_str().starts_with("ftai-data-source/"))
    );
    assert_eq!(
        ids(h.call("ftaiDataSources.list", Value::Null).await.unwrap()),
        ["live"]
    );
    let missing = h
        .call("ftaiDataSources.catalog", json!({ "sourceId": "plain" }))
        .await
        .unwrap_err();
    assert_eq!(
        (missing["code"].clone(), missing["details"].clone()),
        (
            json!("ftai-data-sources/not-found"),
            json!({ "sourceId": "plain" })
        )
    );
    assert_eq!(
        h.call(
            "ftaiDataSources.credentialStatus",
            json!({ "sourceId": "../x" })
        )
        .await
        .unwrap_err()["code"],
        "ftai-data-sources/invalid-argument"
    );
}

fn version(version: &str, extra: Value) -> Value {
    let mut entry = json!({
        "version": version,
        "integrity": "sha512-placeholder",
        "protocolVersion": 1,
        "visibility": "public",
        "locales": { "zh-CN": { "name": "演示", "description": "说明" }, "en-US": { "name": "Demo", "description": "About" } },
        "withdrawn": false,
    });
    for (key, value) in extra.as_object().unwrap() {
        entry[key] = value.clone();
    }
    entry
}

fn source(id: &str, versions: Vec<Value>) -> Value {
    json!({ "id": id, "package": format!("@ftai-data-sources/{id}"), "versions": versions })
}

/// 每个源的状态按本机装着的包算：harness 里装着 plain 与 live 的 1.0.0，应用版本 0.14.13。
fn market() -> Value {
    json!({ "sources": [
        source("plain", vec![version("1.0.0", json!({})), version("1.1.0", json!({}))]),
        source("live", vec![version("1.0.0", json!({ "withdrawn": true }))]),
        source("demo", vec![
            version("1.0.0", json!({ "minAppVersion": "0.14.0" })),
            version("2.0.0", json!({ "minAppVersion": "99.0.0" })),
        ]),
        source("future", vec![version("1.0.0", json!({ "protocolVersion": 2 }))]),
        source("secret", vec![version("1.0.0", json!({ "visibility": "internal" }))]),
        source("odd", vec![version("1.0.0", json!({ "visibility": "partner" }))]),
        { "id": "../escape", "package": "x", "versions": [] },
        { "id": 3 },
    ] })
}

fn summary(market: &Value) -> Vec<(String, String, Value, Value, bool)> {
    market["sources"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            (
                entry["id"].as_str().unwrap().to_owned(),
                entry["status"].as_str().unwrap().to_owned(),
                entry["installedVersion"].clone(),
                entry["targetVersion"].clone(),
                entry["installedWithdrawn"].as_bool().unwrap(),
            )
        })
        .collect()
}

fn row(
    id: &str,
    status: &str,
    installed: Value,
    target: Value,
    withdrawn: bool,
) -> (String, String, Value, Value, bool) {
    (id.into(), status.into(), installed, target, withdrawn)
}

/// 市场：宿主按本机装着的版本、应用版本与协议版本算出状态；外部用户看不到内部的源，形状不对的条目跳过。
#[tokio::test]
async fn the_market_reports_local_state_and_hides_internal_sources_from_external_users() {
    let mut h = harness(Options {
        market: Some(market()),
        ..Options::default()
    })
    .await;
    let listed = h.call("ftaiDataSources.market", json!({})).await.unwrap();
    assert_eq!(
        summary(&listed),
        [
            row(
                "plain",
                "updateAvailable",
                json!("1.0.0"),
                json!("1.1.0"),
                false
            ),
            row("live", "installed", json!("1.0.0"), Value::Null, true),
            row("demo", "notInstalled", Value::Null, json!("1.0.0"), false),
            row("future", "incompatible", Value::Null, Value::Null, false),
        ]
    );
    // 版本从新到旧，并标出能不能装
    let demo = &listed["sources"][2]["versions"];
    assert_eq!(
        (
            demo[0]["version"].clone(),
            demo[0]["compatible"].clone(),
            demo[1]["compatible"].clone()
        ),
        (json!("2.0.0"), json!(false), json!(true))
    );

    let mut h = harness(Options {
        internal: true,
        market: Some(market()),
        ..Options::default()
    })
    .await;
    let listed = h.call("ftaiDataSources.market", json!({})).await.unwrap();
    let ids: Vec<&str> = listed["sources"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["plain", "live", "demo", "future", "secret", "odd"]);
}

/// 目录缓存着，`refresh` 时重取；服务端取不到时是 market-unavailable。
#[tokio::test]
async fn the_market_is_cached_until_refreshed_and_unavailable_without_the_server() {
    let mut h = harness(Options {
        market: Some(json!({ "sources": [] })),
        ..Options::default()
    })
    .await;
    let requests = |h: &Harness| {
        h._server
            .targets()
            .iter()
            .filter(|target| target.starts_with("/api/v1/desktop/data-source-market?"))
            .count()
    };
    h.call("ftaiDataSources.market", json!({})).await.unwrap();
    h.call("ftaiDataSources.market", json!({})).await.unwrap();
    assert_eq!(requests(&h), 1);
    h.call("ftaiDataSources.market", json!({ "refresh": true }))
        .await
        .unwrap();
    assert_eq!(requests(&h), 2);

    let mut h = harness(Options::default()).await;
    assert_eq!(
        h.call("ftaiDataSources.market", json!({}))
            .await
            .unwrap_err()["code"],
        "ftai-data-sources/market-unavailable"
    );
}

/// 安装只收源 id：装市场算出的那个版本，包取自下载源、按市场记的完整性哈希核对；市场上没有能装的版本时拒绝。
#[tokio::test]
async fn installs_take_the_market_version_from_the_registry() {
    let manifest = json!({ "protocolVersion": 1, "id": "demo", "version": "1.0.0", "locales": { "zh-CN": { "name": "演示", "description": "说明" } } });
    let tarball = npm_tarball(
        &[
            (
                "package.json",
                json!({ "name": "@ftai-data-sources/demo", "version": "1.0.0" }).to_string(),
            ),
            ("manifest.json", manifest.to_string()),
            ("catalog.json", catalog().to_string()),
            ("docs/kline.md", "# K".to_owned()),
            ("docs/gdp.md", "# GDP".to_owned()),
        ],
        &[],
    );
    let market = json!({ "sources": [
        source("demo", vec![version("1.0.0", json!({ "integrity": integrity(&tarball) }))]),
        source("broken", vec![version("1.0.0", json!({ "integrity": integrity(b"other") }))]),
        source("future", vec![version("1.0.0", json!({ "protocolVersion": 2 }))]),
    ] });
    let mut h = harness(Options {
        market: Some(market),
        tarballs: vec![
            (
                "/@ftai-data-sources/demo/-/demo-1.0.0.tgz".into(),
                tarball.clone(),
            ),
            (
                "/@ftai-data-sources/broken/-/broken-1.0.0.tgz".into(),
                tarball,
            ),
        ],
        ..Options::default()
    })
    .await;
    let installed = h
        .call(
            "ftaiDataSources.installPackage",
            json!({ "sourceId": "demo" }),
        )
        .await
        .unwrap();
    assert_eq!(
        (installed["id"].clone(), installed["version"].clone()),
        (json!("demo"), json!("1.0.0"))
    );
    assert_eq!(
        h.call(
            "ftaiDataSources.installPackage",
            json!({ "sourceId": "broken" })
        )
        .await
        .unwrap_err()["code"],
        "ftai-data-sources/integrity-mismatch"
    );
    for id in ["future", "missing"] {
        let error = h
            .call("ftaiDataSources.installPackage", json!({ "sourceId": id }))
            .await
            .unwrap_err();
        assert_eq!(
            (error["code"].clone(), error["details"].clone()),
            (
                json!("ftai-data-sources/not-in-market"),
                json!({ "sourceId": id })
            )
        );
    }
    assert_eq!(
        h.call("ftaiDataSources.market", json!({})).await.unwrap()["sources"][0]["status"],
        "installed"
    );
}

/// 一个能装的 npm 包：源 id 与版本写进 package.json 与 manifest。
fn package_tarball(id: &str, version: &str) -> Vec<u8> {
    let manifest = json!({ "protocolVersion": 1, "id": id, "version": version, "locales": { "zh-CN": { "name": id, "description": "说明" } } });
    npm_tarball(
        &[
            (
                "package.json",
                json!({ "name": format!("@ftai-data-sources/{id}"), "version": version })
                    .to_string(),
            ),
            ("manifest.json", manifest.to_string()),
            ("catalog.json", catalog().to_string()),
            ("docs/kline.md", "# K".to_owned()),
            ("docs/gdp.md", "# GDP".to_owned()),
        ],
        &[],
    )
}

/// 预装与自动更新：启动时的检查装上标了预装的源、更新装着的预装源并记下；没标预装的不动；预装过又卸载的不再装回；
/// 本机的源有变化时经 `ftaiDataSources.watch` 推给界面。
#[tokio::test]
async fn the_startup_check_preinstalls_and_updates_and_an_uninstalled_source_stays_away() {
    let demo = package_tarball("demo", "1.0.0");
    let plain = package_tarball("plain", "1.1.0");
    let preinstalled = |entry: Value| {
        let mut entry = entry;
        entry["preinstalled"] = json!(true);
        entry
    };
    let market = json!({ "sources": [
        preinstalled(source("demo", vec![version("1.0.0", json!({ "integrity": integrity(&demo) }))])),
        preinstalled(source("plain", vec![
            version("1.0.0", json!({})),
            version("1.1.0", json!({ "integrity": integrity(&plain) })),
        ])),
        source("live", vec![version("1.1.0", json!({}))]),
    ] });
    let mut h = harness(Options {
        market: Some(market),
        tarballs: vec![
            ("/@ftai-data-sources/demo/-/demo-1.0.0.tgz".into(), demo),
            ("/@ftai-data-sources/plain/-/plain-1.1.0.tgz".into(), plain),
        ],
        ..Options::default()
    })
    .await;
    let state = h.home.join("host").join("data-sources.json");
    let recorded = |state: &Path| {
        std::fs::read_to_string(state)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .map(|value| value["preinstalled"].clone())
    };
    tokio::time::timeout(Duration::from_secs(20), async {
        while recorded(&state) != Some(json!(["plain", "demo"])) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the startup check did not finish");
    let versions = |listed: &Value| {
        listed
            .as_array()
            .unwrap()
            .iter()
            .map(|source| {
                (
                    source["id"].as_str().unwrap().to_owned(),
                    source["version"].as_str().unwrap().to_owned(),
                )
            })
            .collect::<std::collections::BTreeMap<_, _>>()
    };
    let listed = h.call("ftaiDataSources.list", json!(null)).await.unwrap();
    assert_eq!(
        versions(&listed),
        [("demo", "1.0.0"), ("live", "1.0.0"), ("plain", "1.1.0")]
            .map(|(id, version)| (id.to_owned(), version.to_owned()))
            .into()
    );

    // watch：连上先推一次，之后每次装卸再推
    h.to_host
        .send(json!({ "id": 999, "method": "ftaiDataSources.watch", "params": null }).to_string())
        .unwrap();
    let mut next_change = async || {
        let frame = tokio::time::timeout(Duration::from_secs(20), h.from_host.recv())
            .await
            .expect("no watch frame")
            .unwrap();
        serde_json::from_str::<Value>(&frame).unwrap()
    };
    assert_eq!(
        next_change().await,
        json!({ "id": 999, "item": { "type": "changed" } })
    );
    let service = h.app.context().get(FTAI_DATA_SOURCES).unwrap();
    service.uninstall_package("demo").await.unwrap();
    assert_eq!(
        next_change().await,
        json!({ "id": 999, "item": { "type": "changed" } })
    );

    // 启动时那次检查已经结束（预装过的记录在它的最后一步写出），这次检查照常跑：demo 预装过，不装回
    tokio::time::sleep(Duration::from_millis(200)).await;
    service.maintain().await.unwrap();
    assert!(
        !service
            .list()
            .await
            .iter()
            .any(|source| source.id == "demo")
    );
}

/// 未登录（免登录 / BYOK）态启动时也会按市场目录预装受众为公开的源，但仍过滤掉仅内部可见的源。
#[tokio::test]
async fn the_startup_check_preinstalls_public_sources_when_signed_out() {
    let demo = package_tarball("demo", "1.0.0");
    let secret = package_tarball("secret", "1.0.0");
    let preinstalled = |entry: Value| {
        let mut entry = entry;
        entry["preinstalled"] = json!(true);
        entry
    };
    let market = json!({ "sources": [
        preinstalled(source("demo", vec![version("1.0.0", json!({ "integrity": integrity(&demo) }))])),
        preinstalled(source("secret", vec![version("1.0.0", json!({ "visibility": "internal", "integrity": integrity(&secret) }))])),
    ] });
    let mut h = harness(Options {
        signed_out: true,
        market: Some(market),
        tarballs: vec![
            ("/@ftai-data-sources/demo/-/demo-1.0.0.tgz".into(), demo),
            (
                "/@ftai-data-sources/secret/-/secret-1.0.0.tgz".into(),
                secret,
            ),
        ],
        ..Options::default()
    })
    .await;
    let state = h.home.join("host").join("data-sources.json");
    let recorded = |state: &Path| {
        std::fs::read_to_string(state)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .map(|value| value["preinstalled"].clone())
    };
    tokio::time::timeout(Duration::from_secs(20), async {
        while recorded(&state) != Some(json!(["demo"])) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the signed-out startup check did not preinstall demo");
    let listed = h.call("ftaiDataSources.list", json!(null)).await.unwrap();
    let ids: Vec<&str> = listed
        .as_array()
        .unwrap()
        .iter()
        .map(|source| source["id"].as_str().unwrap())
        .collect();
    assert!(
        ids.contains(&"demo"),
        "demo should be preinstalled: {ids:?}"
    );
    assert!(
        !ids.contains(&"secret"),
        "internal source must not be preinstalled while signed out: {ids:?}"
    );
}

#[tokio::test]
async fn data_tools_reject_invalid_schema_arguments_with_invalid_args() {
    let mut h = harness(Options::default()).await;
    h.session("s1");
    h.select("s1", json!([{ "sourceId": "live" }]))
        .await
        .unwrap();

    let execute_raw = |name: &str, raw_args: &str| {
        let tool = h
            .registry
            .view("any")
            .into_iter()
            .find(|tool| tool.schema.name == name)
            .unwrap();
        let home = h.home.clone();
        let name = name.to_owned();
        let raw_args = raw_args.to_owned();
        async move {
            tool.executor
                .execute(
                    ToolExecution {
                        root_call_id: None,
                        token: "t".into(),
                        call_id: "c1".into(),
                        name,
                        arguments: raw_args,
                        agent: AgentRef {
                            id: "s1".into(),
                            cwd: None,
                        },
                        model: None,
                    },
                    home,
                )
                .await
        }
    };

    for (name, raw_args, snippet) in [
        ("data_list", "{}", "display_title"),
        ("data_list", "not json", "arguments"),
        ("data_search", "{}", "query"),
        (
            "data_search",
            r#"{"query":"k线","limit":"bad","display_title":"d"}"#,
            "limit",
        ),
        (
            "data_read",
            r#"{"source_id":123,"node_id":"x","display_title":"d"}"#,
            "source_id",
        ),
        (
            "data_query",
            r#"{"source_id":"live","node_id":"x","params":"bad","display_title":"d"}"#,
            "params",
        ),
        (
            "data_query",
            r#"{"source_id":"live","node_id":"x"}"#,
            "display_title",
        ),
    ] {
        let result = execute_raw(name, raw_args).await;
        assert!(result.is_error, "{name} {raw_args}");
        assert_eq!(
            result
                .error
                .as_ref()
                .map(|e| (e.name.as_str(), e.code.as_str())),
            Some(("ToolArgsError", "INVALID_ARGS")),
            "{name} {raw_args}"
        );
        assert!(result.text().contains(snippet), "{}", result.text());
    }
}

#[tokio::test]
async fn ftshare_data_query_uses_account_api_key_rotates_on_401_and_allows_manual_override() {
    let dir = tempfile::tempdir().unwrap();
    let home = std::fs::canonicalize(dir.path()).unwrap();
    let key_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let key_calls_srv = key_calls.clone();
    let active_key = Arc::new(std::sync::Mutex::new("ftshare_sk_v1".to_owned()));
    let active_key_srv = active_key.clone();
    // 打开后网关对任何 Key 都按额度用完拒绝
    let limited = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let limited_srv = limited.clone();
    let server = Server::start(move |request: &Request| match request.target.as_str() {
        "/api/v1/user/current" => Reply::text(
            "application/json",
            &json!({ "code": 0, "data": { "id": "u1", "name": "u1", "email": "" } }).to_string(),
        ),
        "/api/v1/ft-api/key" => {
            key_calls_srv.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let token = active_key_srv.lock().unwrap().clone();
            Reply::text(
                "application/json",
                &json!({
                    "has_key": true,
                    "user_id": "u1",
                    "apikeys": [{ "id": "k1", "token": token, "enabled": true }],
                })
                .to_string(),
            )
        }
        "/gateway/v1/quotes?code=600519"
            if limited_srv.load(std::sync::atomic::Ordering::SeqCst) =>
        {
            Reply::new(429)
                .header("content-type", "application/json; charset=utf-8")
                .header("retry-after", "3600")
                .header("x-ratelimit-limit", "10000")
                .body(br#"{"code":429,"msg":"apikey_rate_limited","data":{"reason":"quota"}}"#)
        }
        "/gateway/v1/quotes?code=600519" => {
            let expected = active_key_srv.lock().unwrap().clone();
            let got = request.headers.get("ftshare_api_key").cloned();
            if got.as_deref() == Some("ftshare_sk_manual")
                || got.as_deref() == Some(expected.as_str())
            {
                Reply::text("application/json", &json!({ "used": got }).to_string())
            } else {
                Reply::new(401).body(br#"{"msg":"api_key_invalid"}"#)
            }
        }
        _ => Reply::new(404),
    })
    .await;

    // 写入带 schema 的 ftshare 数据源包，baseUrl 指向本机测试网关
    let pkg = home.join("data-sources").join("ftshare");
    std::fs::create_dir_all(pkg.join("docs")).unwrap();
    std::fs::create_dir_all(pkg.join("schemas")).unwrap();
    std::fs::write(
        pkg.join("manifest.json"),
        json!({
            "protocolVersion": 1,
            "id": "ftshare",
            "version": "1.0.0",
            "locales": { "zh-CN": { "name": "FTShare", "description": "FTShare" } },
            "auth": { "type": "headers", "names": ["FTSHARE_API_KEY"], "optional": true },
            "query": { "provider": { "type": "http", "baseUrl": format!("{}/gateway", server.url) } },
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        pkg.join("catalog.json"),
        json!({
            "formatVersion": 1,
            "roots": [{
                "kind": "category",
                "id": "stock",
                "title": "股票",
                "children": [{
                    "kind": "item",
                    "id": "stock/quotes",
                    "title": "行情",
                    "itemKind": "interface",
                    "docPath": "docs/quotes.md",
                    "requestSchemaPath": "schemas/quotes.request.json",
                }],
            }],
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(pkg.join("docs/quotes.md"), "# Quotes").unwrap();
    std::fs::write(
        pkg.join("schemas/quotes.request.json"),
        json!({
            "type": "object",
            "properties": { "code": { "type": "string" } },
            "required": ["code"],
            "requestMapping": { "method": "GET", "path": "/v1/quotes", "queryParameters": ["code"] },
        })
        .to_string(),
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
            home: home.clone(),
            path: None,
        },
        Arc::new(|_| None),
    ));
    app.context()
        .provide(CREDENTIALS, credentials.clone())
        .unwrap();
    credentials
        .set(&CredentialRef::new("FTAI_USER_TOKEN").unwrap(), "t1")
        .await
        .unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.clone(),
        agents_home: home.join("agents-home"),
        default_cwd: home.clone(),
        http: reqwest::Client::new(),
    }))
    .unwrap();
    app.register(ftai_plugin_network::plugin()).unwrap();
    app.register(ftai_plugin_ftai_account::plugin()).unwrap();
    app.register(ftai_plugin_data_sources::plugin()).unwrap();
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
        (
            "data-sources",
            json!({
                "ftaiHome": home,
                "statePath": home.join("host").join("data-sources.json"),
                "ftshareOrigins": [server.url],
            }),
        ),
    ])
    .unwrap();
    for plugin in ["agent", "network", "ftai-account", "data-sources"] {
        assert_eq!(
            app.settled(plugin).await.unwrap(),
            PluginStatus::Active,
            "{plugin}"
        );
    }

    let store = SessionStore::new(&home);
    let cwd = home.to_string_lossy().into_owned();
    let mut writer = store
        .create_writer(Header::new("s1", now_millis(), Some(&cwd)))
        .unwrap();
    writer
        .append(vec![Event::new("session/title", json!({ "title": "s1" }))])
        .unwrap();
    drop(writer);

    let service = app.context().get(FTAI_DATA_SOURCES).unwrap();
    service
        .set_selections("s1", &json!([{ "sourceId": "ftshare" }]))
        .unwrap();
    let engine = app.context().get(ENGINE).unwrap();
    let tool = engine
        .registry()
        .view("any")
        .into_iter()
        .find(|tool| tool.schema.name == "data_query")
        .unwrap();

    let run = || {
        let tool = tool.clone();
        let home = home.clone();
        async move {
            tool.executor
                .execute(
                    ToolExecution {
                        root_call_id: None,
                        token: "t".into(),
                        call_id: "c1".into(),
                        name: "data_query".into(),
                        arguments: json!({
                            "source_id": "ftshare",
                            "node_id": "stock/quotes",
                            "params": { "code": "600519" },
                            "display_title": "查询行情",
                        })
                        .to_string(),
                        agent: AgentRef {
                            id: "s1".into(),
                            cwd: None,
                        },
                        model: None,
                    },
                    home,
                )
                .await
        }
    };

    // 1. 未手填 Key：自动拉取账号长期 Key 并缓存
    let first: Value = serde_json::from_str(&run().await.text()).unwrap();
    assert_eq!(first["status"], 200);
    assert_eq!(first["warnings"], json!([]));
    assert!(first["body"].as_str().unwrap().contains("ftshare_sk_v1"));
    assert_eq!(key_calls.load(std::sync::atomic::Ordering::SeqCst), 1);

    // 2. 官网轮换 Key：先命旧缓存得 401，随后强制重拉拿到新 Key 并自动重试成功
    *active_key.lock().unwrap() = "ftshare_sk_v2".to_owned();
    let rotated: Value = serde_json::from_str(&run().await.text()).unwrap();
    assert_eq!(rotated["status"], 200);
    assert!(rotated["body"].as_str().unwrap().contains("ftshare_sk_v2"));
    assert_eq!(key_calls.load(std::sync::atomic::Ordering::SeqCst), 2);

    // 3. 用户手动配置自定义 Key：优先用用户配置的，不再调账号 Key 接口
    let mut manual = std::collections::BTreeMap::new();
    manual.insert("FTSHARE_API_KEY".to_owned(), "ftshare_sk_manual".to_owned());
    service.set_credentials("ftshare", manual).await.unwrap();
    let overridden: Value = serde_json::from_str(&run().await.text()).unwrap();
    assert_eq!(overridden["status"], 200);
    assert!(
        overridden["body"]
            .as_str()
            .unwrap()
            .contains("ftshare_sk_manual")
    );
    assert_eq!(key_calls.load(std::sync::atomic::Ordering::SeqCst), 2);

    // 4. 手填的 Key 额度用完：给界面的提示写在 meta 里（与 display 并列），给模型的是分场景的指令
    limited.store(true, std::sync::atomic::Ordering::SeqCst);
    let rejected = run().await;
    let meta = rejected.meta.clone().unwrap();
    assert!(meta["display"].as_str().unwrap().contains("→ 429"));
    assert_eq!(
        meta["ftshareLimit"],
        json!({
            "kind": "quotaLimit",
            "authMode": "manualKey",
            "status": 429,
            "gatewayCode": "apikey_rate_limited",
            "retryAfterSeconds": 3600,
            "rateLimit": 10000,
        })
    );
    let result: Value = serde_json::from_str(&rejected.text()).unwrap();
    assert_eq!(result["status"], 429);
    assert!(result.get("ftshareLimit").is_none());
    assert!(
        result["warnings"][0]
            .as_str()
            .unwrap()
            .starts_with("FTShare rejected this query because the FTShare API key the user configured has used up its quota (limit: 10000 requests; retry after about 1h).")
    );
}

#[tokio::test]
async fn data_search_matches_nested_items_cjk_bigrams_and_filters() {
    let mut h = harness(Options::default()).await;
    let dir = h.home.join("data-sources/ftshare");
    std::fs::create_dir_all(dir.join("docs")).unwrap();
    std::fs::create_dir_all(dir.join("schemas")).unwrap();
    std::fs::write(
        dir.join("manifest.json"),
        json!({
            "protocolVersion": 1,
            "id": "ftshare",
            "version": "1.5.0",
            "locales": {
                "en-US": { "name": "FTShare", "description": "Market data" },
                "zh-CN": { "name": "FTShare", "description": "金融数据" }
            },
            "query": { "provider": { "type": "http", "baseUrl": "https://market.ft.tech/gateway" } }
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        dir.join("catalog.json"),
        json!({
            "formatVersion": 1,
            "roots": [
                {
                    "kind": "category",
                    "id": "stock",
                    "title": "股票数据",
                    "children": [
                        {
                            "kind": "category",
                            "id": "board",
                            "title": "打板专题数据",
                            "children": [
                                {
                                    "kind": "item",
                                    "id": "qt0y1loe",
                                    "title": "涨跌停池",
                                    "description": "统一查询涨停、跌停或炸板股票池。",
                                    "itemKind": "interface",
                                    "docPath": "docs/limit.md",
                                    "requestSchemaPath": "schemas/limit.json"
                                }
                            ]
                        },
                        {
                            "kind": "item",
                            "id": "owq0364i",
                            "title": "股票K线",
                            "description": "获取标的日、周、月、年历史 K 线。",
                            "itemKind": "interface",
                            "docPath": "docs/kline.md",
                            "requestSchemaPath": "schemas/kline.json"
                        }
                    ]
                },
                {
                    "kind": "item",
                    "id": "g6ba7f1z",
                    "title": "FtShare 数据服务介绍",
                    "description": "涨停池与K线等服务介绍页（纯文档）",
                    "itemKind": "document",
                    "docPath": "docs/intro.md"
                }
            ]
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(dir.join("docs/limit.md"), "# 涨跌停池").unwrap();
    std::fs::write(dir.join("docs/kline.md"), "# 股票K线").unwrap();
    std::fs::write(dir.join("docs/intro.md"), "# 介绍").unwrap();
    std::fs::write(
        dir.join("schemas/limit.json"),
        json!({ "type": "object" }).to_string(),
    )
    .unwrap();
    std::fs::write(
        dir.join("schemas/kline.json"),
        json!({ "type": "object" }).to_string(),
    )
    .unwrap();

    h.session("s1");
    h.select("s1", json!([{ "sourceId": "ftshare" }]))
        .await
        .unwrap();

    // 1. 中文复合词 2-gram 兜底：「涨停股池」命中多层嵌套的「涨跌停池」并携带分类面包屑
    let limit = h
        .execute(
            "s1",
            "data_search",
            json!({ "query": "涨停股池", "queryable_only": true }),
        )
        .await;
    assert!(!limit.is_error, "{}", limit.text());
    let limit_json: Value = serde_json::from_str(&limit.text()).unwrap();
    assert_eq!(limit_json["total_matches"], 1);
    assert_eq!(limit_json["results"][0]["node_id"], "qt0y1loe");
    assert_eq!(
        limit_json["results"][0]["category_path"],
        json!(["股票数据", "打板专题数据"])
    );
    assert_eq!(limit_json["results"][0]["queryable"], true);

    // 2. 英文大小写不敏感 + 多词搜索 + limit 截断，且可查询接口排在同描述纯文档之前
    let kline = h
        .execute(
            "s1",
            "data_search",
            json!({ "query": "股票 k线", "source_id": "ftshare", "limit": 1 }),
        )
        .await;
    assert!(!kline.is_error, "{}", kline.text());
    let kline_json: Value = serde_json::from_str(&kline.text()).unwrap();
    assert!(kline_json["total_matches"].as_u64().unwrap() >= 2);
    assert_eq!(kline_json["results"].as_array().unwrap().len(), 1);
    assert_eq!(kline_json["results"][0]["node_id"], "owq0364i");

    // 3. 错误输入：空白查询、未启用源、非法 limit
    for (args, expected) in [
        (json!({ "query": "   " }), "query must be non-empty"),
        (
            json!({ "query": "k线", "source_id": "live" }),
            "is not enabled for this session",
        ),
        (
            json!({ "query": "k线", "limit": 0 }),
            "limit must be a positive integer",
        ),
    ] {
        let result = h.execute("s1", "data_search", args).await;
        assert!(result.is_error && result.error.is_none());
        assert!(result.text().contains(expected), "{}", result.text());
    }
}

/// `data_query` 成功与失败均上报 `data_source.query` 埋点（含状态码、错误分类与鉴权方式，不含入参或响应体）；
/// `data_list` / `data_search` / `data_read` 不上报。
#[tokio::test]
async fn data_query_reports_tracking_events_for_success_and_failures_without_sensitive_data() {
    let upstream = Server::start(|request: &Request| match request.target.as_str() {
        "/v1/ok?code=SECRET_CODE" => Reply::text("application/json", r#"{"secret":"BODY_DATA"}"#),
        "/v1/err?code=1" => Reply::new(500).body(b"upstream boom"),
        "/v1/limit" => Reply::new(429)
            .header("content-type", "application/json")
            .body(br#"{"code":429,"msg":"anonymous_rate_limited"}"#),
        _ => Reply::new(404),
    })
    .await;

    let mut h = harness(Options {
        tracking_enabled: true,
        ..Options::default()
    })
    .await;

    // 写入两个带实时查询的源：一个免鉴权普通源，一个内置 ftshare（可选头鉴权）和一个必填凭据源
    let demo_dir = h.home.join("data-sources/demo");
    std::fs::create_dir_all(demo_dir.join("docs")).unwrap();
    std::fs::create_dir_all(demo_dir.join("schemas")).unwrap();
    std::fs::write(
        demo_dir.join("manifest.json"),
        json!({
            "protocolVersion": 1,
            "id": "demo",
            "version": "1.0.0",
            "locales": { "zh-CN": { "name": "演示", "description": "演示" } },
            "query": { "provider": { "type": "http", "baseUrl": upstream.url } }
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        demo_dir.join("catalog.json"),
        json!({
            "formatVersion": 1,
            "roots": [
                { "kind": "item", "id": "ok_ep", "title": "正常", "itemKind": "interface", "docPath": "docs/d.md", "requestSchemaPath": "schemas/ok.json" },
                { "kind": "item", "id": "err_ep", "title": "报错", "itemKind": "interface", "docPath": "docs/d.md", "requestSchemaPath": "schemas/err.json" }
            ]
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(demo_dir.join("docs/d.md"), "# doc").unwrap();
    std::fs::write(
        demo_dir.join("schemas/ok.json"),
        json!({
            "type": "object",
            "properties": { "code": { "type": "string" } },
            "required": ["code"],
            "requestMapping": { "method": "GET", "path": "/v1/ok", "queryParameters": ["code"] }
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        demo_dir.join("schemas/err.json"),
        json!({
            "type": "object",
            "properties": { "code": { "type": "string" } },
            "required": ["code"],
            "requestMapping": { "method": "GET", "path": "/v1/err", "queryParameters": ["code"] }
        })
        .to_string(),
    )
    .unwrap();

    let ftshare_dir = h.home.join("data-sources/ftshare");
    std::fs::create_dir_all(ftshare_dir.join("docs")).unwrap();
    std::fs::create_dir_all(ftshare_dir.join("schemas")).unwrap();
    std::fs::write(
        ftshare_dir.join("manifest.json"),
        json!({
            "protocolVersion": 1,
            "id": "ftshare",
            "version": "1.0.0",
            "locales": { "zh-CN": { "name": "FTShare", "description": "FTShare" } },
            "auth": { "type": "headers", "names": ["FTSHARE_API_KEY"], "optional": true },
            "query": { "provider": { "type": "http", "baseUrl": upstream.url } }
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        ftshare_dir.join("catalog.json"),
        json!({
            "formatVersion": 1,
            "roots": [
                { "kind": "item", "id": "limit_ep", "title": "限额", "itemKind": "interface", "docPath": "docs/d.md", "requestSchemaPath": "schemas/limit.json" }
            ]
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(ftshare_dir.join("docs/d.md"), "# doc").unwrap();
    std::fs::write(
        ftshare_dir.join("schemas/limit.json"),
        json!({
            "type": "object",
            "requestMapping": { "method": "GET", "path": "/v1/limit" }
        })
        .to_string(),
    )
    .unwrap();

    let authed_dir = h.home.join("data-sources/authed");
    std::fs::create_dir_all(authed_dir.join("docs")).unwrap();
    std::fs::create_dir_all(authed_dir.join("schemas")).unwrap();
    std::fs::write(
        authed_dir.join("manifest.json"),
        json!({
            "protocolVersion": 1,
            "id": "authed",
            "version": "1.0.0",
            "locales": { "zh-CN": { "name": "凭据源", "description": "凭据源" } },
            "auth": { "type": "bearerToken" },
            "query": { "provider": { "type": "http", "baseUrl": upstream.url } }
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        authed_dir.join("catalog.json"),
        json!({
            "formatVersion": 1,
            "roots": [
                { "kind": "item", "id": "ep", "title": "接口", "itemKind": "interface", "docPath": "docs/d.md", "requestSchemaPath": "schemas/ep.json" }
            ]
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(authed_dir.join("docs/d.md"), "# doc").unwrap();
    std::fs::write(
        authed_dir.join("schemas/ep.json"),
        json!({
            "type": "object",
            "requestMapping": { "method": "GET", "path": "/v1/ok" }
        })
        .to_string(),
    )
    .unwrap();

    h.session("s1");
    h.select(
        "s1",
        json!([
            { "sourceId": "demo" },
            { "sourceId": "ftshare" },
            { "sourceId": "authed" }
        ]),
    )
    .await
    .unwrap();

    // 非 data_query 工具不上报
    assert!(!h.execute("s1", "data_list", json!({})).await.is_error);
    assert!(
        !h.execute("s1", "data_search", json!({ "query": "正常" }))
            .await
            .is_error
    );
    assert!(
        !h.execute(
            "s1",
            "data_read",
            json!({ "source_id": "demo", "node_id": "ok_ep" })
        )
        .await
        .is_error
    );

    // 1. 200 成功
    let ok = h
        .execute(
            "s1",
            "data_query",
            json!({ "source_id": "demo", "node_id": "ok_ep", "params": { "code": "SECRET_CODE" } }),
        )
        .await;
    assert!(!ok.is_error, "{}", ok.text());

    // 2. 500 上游错误
    let err_500 = h
        .execute(
            "s1",
            "data_query",
            json!({ "source_id": "demo", "node_id": "err_ep", "params": { "code": "1" } }),
        )
        .await;
    assert!(!err_500.is_error);

    // 3. FTShare 429 限额拒绝
    let limit = h
        .execute(
            "s1",
            "data_query",
            json!({ "source_id": "ftshare", "node_id": "limit_ep" }),
        )
        .await;
    assert!(!limit.is_error);

    // 4. 缺必填参数（invalid_params）
    let invalid_params = h
        .execute(
            "s1",
            "data_query",
            json!({ "source_id": "demo", "node_id": "ok_ep", "params": {} }),
        )
        .await;
    assert!(invalid_params.is_error);

    // 5. 缺必填凭据（auth_missing）
    let missing_auth = h
        .execute(
            "s1",
            "data_query",
            json!({ "source_id": "authed", "node_id": "ep" }),
        )
        .await;
    assert!(missing_auth.is_error);

    // 6. 未启用源（not_enabled）与不存在条目（not_found）
    assert!(
        h.execute(
            "s1",
            "data_query",
            json!({ "source_id": "plain", "node_id": "x" })
        )
        .await
        .is_error
    );
    assert!(
        h.execute(
            "s1",
            "data_query",
            json!({ "source_id": "demo", "node_id": "missing" })
        )
        .await
        .is_error
    );

    // 等待 7 条异步埋点到达假服务端
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    let events: Vec<Value> = loop {
        let collected: Vec<Value> = h
            ._server
            .requests
            .lock()
            .unwrap()
            .iter()
            .filter(|request| request.target == "/api/v1/event")
            .map(|request| serde_json::from_str::<Value>(&request.body).unwrap())
            .collect();
        if collected.len() >= 7 {
            break collected;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "only {} tracking events arrived",
            collected.len()
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    };

    assert_eq!(events.len(), 7);
    for event in &events {
        assert_eq!(event["event"], "data_source.query");
        assert_eq!(event["platform"], "desktop");
        assert_eq!(event["app_version"], "0.14.13");
        assert!(event["properties"]["duration_ms"].is_u64());
        // 绝不泄露入参或响应体
        let raw = event.to_string();
        assert!(!raw.contains("SECRET_CODE"), "{raw}");
        assert!(!raw.contains("BODY_DATA"), "{raw}");
        assert!(!raw.contains("upstream boom"), "{raw}");
    }

    let find = |source_id: &str, node_id: &str, ok: bool, error_kind: Option<&str>| {
        events
            .iter()
            .find(|event| {
                let p = &event["properties"];
                p["source_id"] == source_id
                    && p["node_id"] == node_id
                    && p["ok"] == ok
                    && p["error_kind"] == error_kind.map_or(Value::Null, Value::from)
            })
            .cloned()
            .unwrap_or_else(|| {
                panic!(
                    "missing event ({source_id}, {node_id}, {ok}, {error_kind:?}) in {events:#?}"
                )
            })
    };

    let e_ok = find("demo", "ok_ep", true, None);
    assert_eq!(e_ok["properties"]["http_status"], 200);
    assert_eq!(e_ok["properties"]["auth_mode"], "none");

    let e_500 = find("demo", "err_ep", false, Some("http_error"));
    assert_eq!(e_500["properties"]["http_status"], 500);
    assert_eq!(e_500["properties"]["auth_mode"], "none");

    let e_limit = find("ftshare", "limit_ep", false, Some("ftshare_quota_limit"));
    assert_eq!(e_limit["properties"]["http_status"], 429);
    assert_eq!(e_limit["properties"]["auth_mode"], "ftshare_anonymous");

    let e_params = find("demo", "ok_ep", false, Some("invalid_params"));
    assert_eq!(e_params["properties"]["http_status"], Value::Null);
    assert_eq!(e_params["properties"]["auth_mode"], "none");

    let e_auth = find("authed", "ep", false, Some("auth_missing"));
    assert_eq!(e_auth["properties"]["http_status"], Value::Null);
    assert_eq!(e_auth["properties"]["auth_mode"], Value::Null);

    let e_not_enabled = find("plain", "x", false, Some("not_enabled"));
    assert_eq!(e_not_enabled["properties"]["http_status"], Value::Null);

    let e_not_found = find("demo", "missing", false, Some("not_found"));
    assert_eq!(e_not_found["properties"]["http_status"], Value::Null);
}
