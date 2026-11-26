//! Agent 预设：名册与默认预设、建会话时定下预设、第一轮之前换、之后锁定，预设套上的
//! 身份段，以及预设撤销后会话能看不能接着对话、重新注册后恢复。

use std::path::Path;
use std::sync::Arc;

#[path = "support/session_shapes.rs"]
mod session_shapes;

use ftai_agent::engine::Engine;
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{
    AGENT_PRESETS_API, AgentPresetDefinition, Caller, Capabilities, Registration, ToolFilter,
};
use ftai_framework::{App, Context, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_remote::{REMOTE, Remote, RemoteError};
use ftai_session::{Event, Header, SessionStore, now_millis};
use futures::{FutureExt, StreamExt};
use serde_json::{Value, json};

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

fn registration(scope: &Context) -> Registration {
    Registration {
        scope: scope.clone(),
        caller: Caller {
            plugin: Some("@acme/roles".into()),
            first_party: false,
            app: None,
            capabilities: Capabilities::ALL,
        },
        callback: Arc::new(|_| async { Ok(Value::Null) }.boxed()),
        stream: Arc::new(|_| futures::stream::empty().boxed()),
        pull: Arc::new(|_| futures::stream::empty().boxed()),
    }
}

fn definition() -> AgentPresetDefinition {
    AgentPresetDefinition {
        id: "role".into(),
        name: Some("Role".into()),
        description: None,
        order: Some(1),
        persona: Some("You are the role.".into()),
        tools: Some(ToolFilter {
            allow: None,
            deny: Some(vec!["bash".into()]),
        }),
    }
}

async fn persona(engine: &Engine, session: &str) -> String {
    ftai_agent::assembly::read(engine, Some(session.into()))
        .await
        .unwrap()
        .sections
        .into_iter()
        .find(|section| section.name == "deployment:persona-prefix")
        .map(|section| section.text)
        .unwrap()
}

fn code(error: &anyhow::Error) -> String {
    error
        .downcast_ref::<RemoteError>()
        .map(|error| error.code.clone())
        .or_else(|| {
            error
                .downcast_ref::<ftai_ext::ApiError>()
                .map(|error| error.code.to_owned())
        })
        .unwrap_or_default()
}

#[tokio::test]
async fn sessions_keep_the_preset_they_start_with() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (app, engine) = engine(home.path(), workspace.path()).await;
    let presets = app.context().get(AGENT_PRESETS_API).unwrap();
    let builtin = engine.presets().roster();
    assert_eq!(builtin.default_id, "ftai");
    assert_eq!(builtin.presets.len(), 1);
    assert!(builtin.presets[0].builtin && builtin.presets[0].is_default);

    let plugin = app.context().child("plugin");
    presets
        .register(&registration(&plugin), definition())
        .unwrap();
    let error = presets
        .register(&registration(&plugin), definition())
        .unwrap_err();
    assert_eq!(code(&error), "agent-preset/invalid");
    let roster = engine.presets().roster();
    assert_eq!(
        roster
            .presets
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["ftai", "role"]
    );
    assert_eq!(roster.presets[1].plugin.as_deref(), Some("@acme/roles"));

    // 建会话时定下：记进会话头，身份段换成预设的，回复语言规则照旧在它后面
    let deployment = {
        let plain = engine.create("plain", None).await.unwrap();
        assert_eq!(plain.header().agent_preset.as_deref(), Some("ftai"));
        persona(&engine, "plain").await
    };
    let role = engine
        .create_with("in-role", None, Vec::new(), Some("role"))
        .await
        .unwrap();
    assert_eq!(role.header().agent_preset.as_deref(), Some("role"));
    assert_eq!(persona(&engine, "in-role").await, "You are the role.");
    let assembly = ftai_agent::assembly::read(&engine, Some("in-role".into()))
        .await
        .unwrap();
    let names: Vec<&str> = assembly
        .sections
        .iter()
        .map(|section| section.name.as_str())
        .collect();
    let at = names
        .iter()
        .position(|name| *name == "deployment:persona-prefix")
        .unwrap();
    assert_eq!(names[at + 1], "deployment:reply-language");
    let missing = engine
        .create_with("nowhere", None, Vec::new(), Some("missing"))
        .await
        .err()
        .unwrap();
    assert_eq!(code(&missing), "agent-preset/not-found");

    // 第一轮之前换：记 agent-preset/selected，组合跟着换
    let plain = engine.session("plain").unwrap().unwrap();
    assert_eq!(
        engine.presets().select(&engine, &plain, "role").unwrap(),
        "role"
    );
    assert_eq!(persona(&engine, "plain").await, "You are the role.");
    assert_eq!(
        engine.session_preset("plain").unwrap().as_deref(),
        Some("role")
    );
    let selected: Vec<Value> = plain
        .events_json()
        .into_iter()
        .filter(|event| event["type"] == "agent-preset/selected")
        .collect();
    assert_eq!(selected.len(), 1);
    assert_eq!(selected[0]["data"], json!({ "agentPreset": "role" }));
    assert_eq!(
        engine.presets().select(&engine, &plain, "role").unwrap(),
        "role"
    );
    assert_eq!(
        plain.events_json().len(),
        1,
        "selecting the same preset records nothing"
    );
    assert_eq!(
        engine.presets().select(&engine, &plain, "ftai").unwrap(),
        "ftai"
    );
    assert_eq!(persona(&engine, "plain").await, deployment);

    // 开始过一轮的锁定
    let cwd = workspace.path().to_string_lossy();
    let mut writer = SessionStore::new(home.path())
        .create_writer(Header::new("started", now_millis(), Some(&cwd)))
        .unwrap();
    writer
        .append(vec![Event::new("turn/start", json!({ "turn": 1 }))])
        .unwrap();
    drop(writer);
    let started = engine.session("started").unwrap().unwrap();
    let locked = engine
        .presets()
        .select(&engine, &started, "role")
        .unwrap_err();
    assert_eq!(locked.code, "agent-preset/locked");

    // 默认预设只由用户改，写进数据目录
    engine.presets().set_default("role").unwrap();
    assert_eq!(engine.presets().roster().default_id, "role");
    let fresh = engine.create("fresh", None).await.unwrap();
    assert_eq!(fresh.header().agent_preset.as_deref(), Some("role"));
    let saved: Value =
        serde_json::from_slice(&std::fs::read(home.path().join("agent-presets.json")).unwrap())
            .unwrap();
    assert_eq!(saved, json!({ "default": "role" }));

    // 插件停用：预设没了，用它的会话能看、不能接着对话，默认退回内置的；身份段回到 FtAi 的
    plugin.dispose();
    let roster = engine.presets().roster();
    assert_eq!(roster.presets.len(), 1);
    assert_eq!(
        (
            roster.default_id.as_str(),
            roster.selected_default.as_deref()
        ),
        ("ftai", Some("role"))
    );
    assert_eq!(
        engine.session_preset("in-role").unwrap().as_deref(),
        Some("role")
    );
    let unavailable = engine.presets().ensure_available(&role).unwrap_err();
    assert_eq!(unavailable.code, "agent-preset/not-found");
    assert_eq!(persona(&engine, "in-role").await, deployment);
    let changes = engine.presets().watch();

    // 插件重新启用：内存里的会话当场套回
    let again = app.context().child("plugin-again");
    presets
        .register(&registration(&again), definition())
        .unwrap();
    assert!(changes.has_changed().unwrap());
    engine.presets().ensure_available(&role).unwrap();
    assert_eq!(persona(&engine, "in-role").await, "You are the role.");
    assert_eq!(engine.presets().roster().default_id, "role");
    // 写下的会话（会话头里的第三方预设、agent-preset/selected）在 0.12 核对过的范围里
    session_shapes::check(home.path());
}
