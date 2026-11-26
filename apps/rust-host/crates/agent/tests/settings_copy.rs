//! 定时任务的运行会话：`fork::create_with_settings` 只复制来源会话每类设置的最后一次选择，不带消息，
//! 写出的会话不超出登记过的写法（`fixtures/session-shapes.json`）。

#[path = "support/session_shapes.rs"]
mod session_shapes;

use std::path::Path;
use std::sync::Arc;

use ftai_agent::engine::Engine;
use ftai_agent::fork::create_with_settings;
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_remote::{REMOTE, Remote};
use serde_json::{Value, json};

/// 只有 Agent 核心的宿主：这里不跑轮次，不要模型路由。
async fn engine(home: &Path, workspace: &Path) -> (App, Arc<Engine>) {
    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.to_path_buf(),
        agents_home: home.join("agents"),
        default_cwd: workspace.to_path_buf(),
        http: ftai_llm::http_client().unwrap(),
    }))
    .unwrap();
    app.compose(&[("agent", Value::Null)]).unwrap();
    assert_eq!(app.settled("agent").await.unwrap(), PluginStatus::Active);
    let engine = app.context().get(ENGINE).unwrap();
    (app, engine)
}

#[tokio::test]
async fn a_settings_copy_keeps_only_the_latest_choice_of_each_setting() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let (_app, engine) = engine(&home, &workspace).await;
    let cwd = workspace.to_str().unwrap();
    let source = engine
        .create_with("source", Some(cwd), Vec::new(), None)
        .await
        .unwrap();
    engine.set_permission_preset(&source, "guardian").unwrap();
    engine
        .set_permission_preset(&source, "workspace-write")
        .unwrap();
    for enabled in [true, false] {
        engine
            .append_plugin_record(
                "source",
                "plugin:ftai/web-search",
                json!({ "enabled": enabled }),
            )
            .unwrap();
    }
    engine
        .append_plugin_record(
            "source",
            "plugin:ftai/data-sources",
            json!({ "selections": [{ "sourceId": "news" }] }),
        )
        .unwrap();
    engine
        .append_plugin_record(
            "source",
            "plugin:other/unrelated",
            json!({ "note": "skip" }),
        )
        .unwrap();

    let copy = create_with_settings(&engine, "source").await.unwrap();
    assert_ne!(copy.id, "source");
    assert_eq!(copy.header().cwd, source.header().cwd);
    let events = copy.events_json();
    let of = |kind: &str| {
        events
            .iter()
            .filter(|event| event["type"] == kind)
            .collect::<Vec<_>>()
    };
    assert_eq!(of("permission/preset").len(), 1);
    assert_eq!(
        of("permission/preset")[0]["data"]["preset"],
        "workspace-write"
    );
    assert_eq!(of("plugin:ftai/web-search").len(), 1);
    assert_eq!(of("plugin:ftai/web-search")[0]["data"]["enabled"], false);
    assert_eq!(of("plugin:ftai/web-search")[0]["ignorable"], true);
    assert_eq!(of("plugin:ftai/data-sources").len(), 1);
    assert!(of("plugin:other/unrelated").is_empty());
    assert!(of("user/message").is_empty());
    session_shapes::check(&home);
}
