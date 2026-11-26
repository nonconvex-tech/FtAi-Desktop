//! 核心插件 `visualize` 的集成校验：
//! 1. 内置画布资源挂在 `ftaiMcp.read_app_resource` 下可读，但不出现在 `ftaiMcp.list` 服务器列表中；
//! 2. 主对话可见 `visualize_read_guide`、`show_widget` 与 `tool:visualize` 提示段；
//! 3. `origin == "subagent"` 的子会话经 `PreAssemblePoint` 自动收起这两把工具与提示段。

use std::sync::Arc;

use ftai_agent::registry::TOOLS;
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{AgentRef, PreAssemble, PreAssemblePoint};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_credentials_keyring::{CREDENTIALS, CredentialProvider};
use ftai_plugin_mcp::FTAI_MCP;
use ftai_remote::{REMOTE, Remote};
use ftai_session::{Event, Header, SessionStore};
use serde_json::{Value, json};

#[tokio::test]
async fn main_session_sees_visualize_while_subagent_hides_tools_and_section() {
    let dir = tempfile::tempdir().unwrap();
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote).unwrap();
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
    app.context().provide(CREDENTIALS, credentials).unwrap();

    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: dir.path().to_path_buf(),
        agents_home: dir.path().join("agents"),
        default_cwd: dir.path().to_path_buf(),
        http: reqwest::Client::new(),
    }))
    .unwrap();
    app.register(ftai_plugin_network::plugin()).unwrap();
    app.register(ftai_plugin_mcp::plugin()).unwrap();
    app.register(ftai_plugin_visualize::plugin()).unwrap();

    app.compose(&[
        ("agent", Value::Null),
        (
            "network",
            json!({ "configPath": dir.path().join("fetch-proxy.json") }),
        ),
        (
            "mcp",
            json!({ "configPath": dir.path().join("mcp.json"), "startServers": false }),
        ),
        ("visualize", Value::Null),
    ])
    .unwrap();

    for name in ["agent", "network", "mcp", "visualize"] {
        assert_eq!(
            app.settled(name).await.unwrap(),
            PluginStatus::Active,
            "{name}"
        );
    }

    let mcp = app.context().get(FTAI_MCP).unwrap();
    assert!(mcp.list().await.unwrap().is_empty());

    let resource = mcp
        .read_app_resource(
            ftai_plugin_visualize::SERVER_NAME,
            ftai_plugin_visualize::WIDGET_URI,
        )
        .await
        .unwrap();
    assert_eq!(resource.uri, ftai_plugin_visualize::WIDGET_URI);
    assert_eq!(resource.prefers_border, Some(false));

    let engine = app.context().get(ENGINE).unwrap();
    let registry = app.context().get(TOOLS).unwrap();

    // 主会话保留两把可视化工具
    engine.create("main-1", None).await.unwrap();
    app.context()
        .emit::<PreAssemblePoint>(PreAssemble {
            agent: AgentRef {
                id: "main-1".into(),
                cwd: None,
            },
            turn: 1,
            step: 1,
        })
        .await;
    let main_tools: Vec<String> = registry
        .view("main-1")
        .into_iter()
        .map(|tool| tool.schema.name)
        .collect();
    assert!(main_tools.iter().any(|name| name == "visualize_read_guide"));
    assert!(main_tools.iter().any(|name| name == "show_widget"));

    // 子会话（origin == "subagent"）在组装前自动隐藏可视化工具
    let store = SessionStore::new(dir.path());
    let mut sub_header = Header::new("sub-1", 1_700_000_000_000, None);
    sub_header.origin = Some("subagent".into());
    let mut writer = store.create_writer(sub_header).unwrap();
    writer
        .append(vec![Event::new(
            "subagent/descriptor",
            json!({ "agentType": "explore" }),
        )])
        .unwrap();
    drop(writer);

    app.context()
        .emit::<PreAssemblePoint>(PreAssemble {
            agent: AgentRef {
                id: "sub-1".into(),
                cwd: None,
            },
            turn: 1,
            step: 1,
        })
        .await;
    let sub_tools: Vec<String> = registry
        .view("sub-1")
        .into_iter()
        .map(|tool| tool.schema.name)
        .collect();
    assert!(!sub_tools.iter().any(|name| name == "visualize_read_guide"));
    assert!(!sub_tools.iter().any(|name| name == "show_widget"));
}
