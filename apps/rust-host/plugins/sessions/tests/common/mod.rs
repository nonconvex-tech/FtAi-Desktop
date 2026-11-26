//! 测试共用：起 Agent 核心、附件库与本插件，经宿主协议调方法，写会话。

use std::path::Path;
use std::sync::Arc;

use ftai_agent::remote::EngineConfig;
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_remote::{REMOTE, Remote, serve_connection};
use ftai_session::{Event, Header, SessionStore, now_millis};
use serde_json::{Value, json};
use tokio::sync::mpsc;

/// Agent 核心、附件库与本插件。
pub async fn host(home: &Path) -> (App, Arc<Remote>) {
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.to_path_buf(),
        agents_home: home.join("agents-home"),
        default_cwd: home.to_path_buf(),
        http: reqwest::Client::new(),
    }))
    .unwrap();
    app.register(ftai_agent::attachments::plugin()).unwrap();
    app.register(ftai_plugin_sessions::plugin()).unwrap();
    app.compose(&[
        ("agent", Value::Null),
        ("attachments", json!({ "home": home })),
        ("sessions", json!({ "home": home })),
    ])
    .unwrap();
    for plugin in ["agent", "attachments", "sessions"] {
        assert_eq!(
            app.settled(plugin).await.unwrap(),
            PluginStatus::Active,
            "{plugin}"
        );
    }
    (app, remote)
}

/// 经宿主协议调一次方法。
pub async fn call(remote: &Arc<Remote>, method: &str, params: Value) -> Result<Value, Value> {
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
    tokio::spawn(serve_connection(remote.clone(), Lines(incoming), outgoing));
    to_host
        .send(json!({ "id": 1, "method": method, "params": params }).to_string())
        .unwrap();
    let frame: Value = serde_json::from_str(&from_host.recv().await.unwrap()).unwrap();
    match frame.get("error") {
        Some(error) => Err(error.clone()),
        None => Ok(frame["result"].clone()),
    }
}

/// 写一个会话（项目目录 `cwd`），返回它的写句柄：留着就是另一个宿主正开着它。
pub fn session(home: &Path, id: &str, cwd: &Path) -> ftai_session::Writer {
    let mut writer = SessionStore::new(home)
        .create_writer(Header::new(id, now_millis(), Some(&cwd.to_string_lossy())))
        .unwrap();
    writer
        .append(vec![Event::new("session/title", json!({ "title": "t" }))])
        .unwrap();
    writer
}
