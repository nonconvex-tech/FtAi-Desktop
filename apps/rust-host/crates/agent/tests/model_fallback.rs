//! 已安排任务运行前的模型可用性检查 `Engine::session_model_available`：账号或主体切换后会话记下的模型
//! 不再可用时返回 false，跳过执行并由用户手动更换模型；原模型恢复可用或会话改选可用模型后返回 true。

use std::path::Path;
use std::sync::Arc;

use ftai_agent::engine::Engine;
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{ModelApi, ModelRoute, ModelSpec, RouteCredentials};
use ftai_framework::{App, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes, RouteHandle};
use ftai_remote::{Caller, REMOTE, Remote};
use futures::future::BoxFuture;
use futures::{FutureExt, StreamExt};
use serde_json::{Value, json};

struct NoCredentials;

impl CredentialSource for NoCredentials {
    fn credentials(
        &self,
        _provider: &str,
        _api: ModelApi,
    ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
        async { unreachable!("this test sends no requests") }.boxed()
    }
}

fn spec(id: &str) -> ModelSpec {
    ModelSpec {
        id: id.into(),
        name: id.into(),
        api: ModelApi::OpenaiCompletions,
        context_window: 200_000,
        max_output_tokens: 32_768,
        reasoning_efforts: Vec::new(),
        default_reasoning_effort: None,
        images: false,
        hidden: false,
        reserve_output: false,
        verbosity: None,
        compat: None,
    }
}

struct Host {
    _app: App,
    engine: Arc<Engine>,
    _hosted: RouteHandle,
    other: RouteHandle,
}

async fn host(home: &Path, workspace: &Path) -> Host {
    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    let routes = Arc::new(ModelRoutes::default());
    app.context().provide(LLM, routes.clone()).unwrap();
    let route = |provider: &str, model: &str| ModelRoute {
        provider: provider.into(),
        display_name: provider.into(),
        models: vec![spec(model)],
    };
    let hosted = routes
        .register(
            &app.context().child("hosted"),
            route("hosted", "main"),
            Arc::new(NoCredentials),
        )
        .unwrap();
    hosted.set_default_model(Some("main".into()));
    let other = routes
        .register(
            &app.context().child("other"),
            route("other", "special"),
            Arc::new(NoCredentials),
        )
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
    Host {
        _app: app,
        engine,
        _hosted: hosted,
        other,
    }
}

#[tokio::test]
async fn reports_unavailable_after_route_change_and_recovers_after_reselect_or_restore() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let host = host(&dir.path().join("home"), &workspace).await;
    let engine = &host.engine;
    let cwd = workspace.to_str();

    let task = engine
        .create_with("task", cwd, Vec::new(), None)
        .await
        .unwrap();
    // 尚未绑定具体模型的会话不按不可用拦截
    assert!(engine.session_model_available("task").await.unwrap());

    engine
        .select_model(&task, "other", "special", None)
        .unwrap();
    assert!(engine.session_model_available("task").await.unwrap());

    // 切换账号/主体后，原模型不在可用路由中：返回 false，且不自动改写会话模型选择
    host.other.replace(Vec::new());
    assert!(!engine.session_model_available("task").await.unwrap());

    // 切回原账号（路由恢复）后重新可用
    host.other.replace(vec![spec("special")]);
    assert!(engine.session_model_available("task").await.unwrap());

    // 再次失效后，用户手动更换到当前账号可用模型后恢复可用
    host.other.replace(Vec::new());
    assert!(!engine.session_model_available("task").await.unwrap());
    engine.select_model(&task, "hosted", "main", None).unwrap();
    assert!(engine.session_model_available("task").await.unwrap());

    // 不存在的会话返回 false
    assert!(!engine.session_model_available("missing").await.unwrap());
}

/// 不联网，以有结构的失败验证真正选到的来源和历史记录。
struct Restricted;

impl CredentialSource for Restricted {
    fn credentials(
        &self,
        _: &str,
        _: ModelApi,
    ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
        async {
            let mut error = LlmError::unrecoverable(ftai_llm::ErrorCode::Quota, "denied");
            error.provider = Some(Box::new(ftai_ext::ProviderErrorDetails {
                code: Some("usage_exhausted".into()),
                ..Default::default()
            }));
            Err(error)
        }
        .boxed()
    }
}

async fn call(app: &App, caller: Caller, method: &str, params: Value) -> Value {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let frame = json!({"method": method, "id": 1, "params": params, "caller": "desktop"});
    let input = futures::stream::iter([frame.to_string()]).chain(futures::stream::pending());
    let task = tokio::spawn(ftai_remote::serve(
        app.context().get(REMOTE).unwrap(),
        caller,
        input,
        tx,
    ));
    let response = rx.recv().await.unwrap();
    task.abort();
    serde_json::from_str(&response).unwrap()
}

/// 会话记着的路由随登录主体撤下后，带着新路由的模型发送：按新模型执行并记进会话，不因旧记录失效而拒绝。
#[tokio::test]
async fn a_prompt_with_an_available_model_replaces_the_sessions_unavailable_one() {
    let home = tempfile::tempdir().unwrap();
    let host = host(home.path(), home.path()).await;
    let (app, engine) = (&host._app, &host.engine);
    let session = engine
        .create_with("s", home.path().to_str(), Vec::new(), None)
        .await
        .unwrap();
    engine
        .select_model(&session, "other", "special", None)
        .unwrap();
    host.other.replace(Vec::new());
    let routes = app.context().get(LLM).unwrap();
    let _next = routes
        .register(
            app.context(),
            ModelRoute {
                provider: "next".into(),
                display_name: "Next".into(),
                models: vec![spec("main")],
            },
            Arc::new(Restricted),
        )
        .unwrap();
    let prompt = json!({"sessionId":"s", "requestId":"first", "texts":["hello"], "setup":{
        "provider":"next", "model":"main", "permissionPreset":"read-only"
    }});
    let response = call(app, Caller::Desktop, "session.prompt", prompt).await;
    assert!(response.get("error").is_none(), "{response}");
    session.when_idle().await;
    let events = session.events_json();
    let end = events
        .iter()
        .find(|event| event["type"] == "turn/end")
        .unwrap();
    assert_eq!(end["data"]["reason"]["error"]["provider"], "next");
    assert!(engine.session_model_available("s").await.unwrap());
}

#[tokio::test]
async fn only_explicit_desktop_input_can_start_a_restricted_task() {
    let home = tempfile::tempdir().unwrap();
    let host = host(home.path(), home.path()).await;
    let (app, engine) = (&host._app, &host.engine);
    let routes = app.context().get(LLM).unwrap();
    let handle = routes
        .register_subscription(
            app.context(),
            ModelRoute {
                provider: "personal".into(),
                display_name: "Personal".into(),
                models: vec![spec("main")],
            },
            Arc::new(Restricted),
        )
        .unwrap();
    let setup = json!({"provider":"personal","model":"main","permissionPreset":"read-only"});
    let prompt = json!({"sessionId":"s", "requestId":"first", "texts":["hello"], "setup":setup});
    for caller in [Caller::Desktop, Caller::Local, Caller::Controller] {
        for (method, key) in [("models.catalog", "result"), ("models.watch", "item")] {
            let response = call(app, caller, method, Value::Null).await;
            let catalog = &response[key];
            assert_eq!(catalog["defaultSelection"]["providerName"], "hosted");
            let personal = catalog["providers"]
                .as_array()
                .unwrap()
                .iter()
                .find(|p| p["name"] == "personal");
            assert_eq!(
                personal.map(|p| &p["subscription"]),
                (caller == Caller::Desktop).then_some(&Value::Bool(true))
            );
        }
        let mut delegated = prompt.clone();
        delegated["delegated"] = (caller == Caller::Desktop).into();
        assert_eq!(
            call(app, caller, "session.prompt", delegated).await["error"]["code"],
            "llm/provider-unavailable"
        );
    }
    let generator = engine.generator();
    assert!(generator.bound_route("personal", "main").is_err());
    let request = ftai_ext::GenerateRequest {
        provider: "personal".into(),
        model: "main".into(),
        ..Default::default()
    };
    for stream in [
        generator.stream(request.clone()),
        generator.plugin_stream(request.clone(), None),
        generator.plugin_stream(request.clone(), routes.subscription("personal", "main")),
    ] {
        assert_eq!(
            stream.collect::<Vec<_>>().await.last().unwrap()["reason"]["failure"]["code"],
            "NO_ADAPTER"
        );
    }
    // 拦截器不能替换受限模型，反向也不能把普通调用改成受限调用。
    app.context()
        .on_waterfall::<ftai_ext::AgentRequestPoint, _, _>(|request, _| async move {
            ftai_ext::AgentRequestDecision::Use(ftai_ext::LlmCallConfig {
                provider: if request.agent.id == "s" {
                    "hosted"
                } else {
                    "personal"
                }
                .into(),
                model: "main".into(),
                ..Default::default()
            })
        });
    let response = call(app, Caller::Desktop, "session.prompt", prompt.clone()).await;
    assert!(response.get("error").is_none(), "{response}");
    let session = engine.session("s").unwrap().unwrap();
    session.when_idle().await;
    let events = session.events_json();
    let end = events
        .iter()
        .find(|event| event["type"] == "turn/end")
        .unwrap();
    let failure = &end["data"]["reason"]["error"];
    assert_eq!(failure["provider"], "personal");
    assert_eq!(failure["providerCode"], "usage_exhausted");
    assert_eq!(failure["code"], "QUOTA");
    assert!(!engine.session_model_available("s").await.unwrap());
    assert!(ftai_agent::turn::deliver(engine, "s", vec![], json!({"kind":"user"})).is_err());
    for caller in [Caller::Local, Caller::Controller, Caller::Desktop] {
        let implicit =
            json!({"sessionId":"s", "requestId":"next", "texts":["more"], "mode":"steer"});
        assert_eq!(
            call(app, caller, "session.prompt", implicit).await["error"]["code"],
            "llm/provider-unavailable"
        );
        if caller != Caller::Desktop {
            assert!(
                call(app, caller, "session.compact", json!({"sessionId":"s"}))
                    .await
                    .get("error")
                    .is_some()
            );
        }
    }
    let mut ordinary = prompt;
    ordinary["sessionId"] = "ordinary".into();
    ordinary["setup"]["provider"] = "hosted".into();
    let response = call(app, Caller::Desktop, "session.prompt", ordinary).await;
    assert!(response.get("error").is_none(), "{response}");
    let ordinary = engine.session("ordinary").unwrap().unwrap();
    ordinary.when_idle().await;
    assert!(
        ordinary
            .events_json()
            .iter()
            .any(|event| event["type"] == "turn/end"
                && event["data"]["reason"]["error"]["code"] == "INVALID_REQUEST")
    );
    handle.replace_subscription(vec![], Arc::new(Restricted));
    let row = engine
        .catalog()
        .into_iter()
        .find(|row| row.id == "s")
        .unwrap();
    assert_eq!(row.model.unwrap()["providerName"], "personal");
}

#[tokio::test]
async fn queued_desktop_input_cannot_be_joined_by_plugins_or_a_different_account() {
    struct Held(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>);
    impl CredentialSource for Held {
        fn credentials(
            &self,
            _: &str,
            _: ModelApi,
        ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
            let (entered, release) = (self.0.clone(), self.1.clone());
            async move {
                entered.notify_one();
                release.notified().await;
                Err(LlmError::unrecoverable(
                    ftai_llm::ErrorCode::MissingCredential,
                    "expired",
                ))
            }
            .boxed()
        }
    }
    let home = tempfile::tempdir().unwrap();
    let host = host(home.path(), home.path()).await;
    let (app, engine) = (&host._app, &host.engine);
    let routes = app.context().get(LLM).unwrap();
    let held = Arc::new(Held(Arc::default(), Arc::default()));
    let handle = routes
        .register_subscription(
            app.context(),
            ModelRoute {
                provider: "personal".into(),
                display_name: "Personal".into(),
                models: vec![spec("main")],
            },
            held.clone(),
        )
        .unwrap();
    let mut input = json!({"sessionId":"active", "requestId":"run", "texts":["local"], "setup":{
        "provider":"personal", "model":"main", "permissionPreset":"read-only"
    }});
    assert!(
        call(app, Caller::Desktop, "session.prompt", input.clone())
            .await
            .get("error")
            .is_none()
    );
    held.0.notified().await;
    let session = engine.session("active").unwrap().unwrap();
    let queue = json!({"sessionId":"active", "requestId":"queue", "texts":["queued"]});
    for caller in [Caller::Controller, Caller::Local, Caller::Desktop] {
        let mut delegated = queue.clone();
        delegated["delegated"] = (caller == Caller::Desktop).into();
        delegated["mode"] = "steer".into();
        assert_eq!(
            call(app, caller, "session.prompt", delegated).await["error"]["code"],
            "llm/provider-unavailable"
        );
    }
    let caller = ftai_ext::Caller {
        plugin: Some("probe".into()),
        first_party: false,
        app: None,
        capabilities: ftai_ext::Capabilities::ALL,
        process: 1,
    };
    let plugin = app.context().get(ftai_ext::TURN_API).unwrap();
    let spoofed = ftai_ext::UserMessage {
        content: vec![ftai_ext::UserContent::Text {
            text: "spoof".into(),
        }],
        source: json!({"kind":"user", "rpcId":"queue"}),
        role: ftai_ext::UserRole::User,
        id: "copy".into(),
    };
    assert!(
        plugin
            .send(
                &caller,
                "active".into(),
                spoofed,
                ftai_ext::InboxTarget::NextStep,
                true
            )
            .await
            .is_err()
    );
    assert!(
        call(app, Caller::Desktop, "session.prompt", queue)
            .await
            .get("error")
            .is_none()
    );
    handle.replace_subscription(vec![spec("main")], Arc::new(Restricted));
    input["requestId"] = "different".into();
    assert!(
        call(app, Caller::Desktop, "session.prompt", input.clone())
            .await
            .get("error")
            .is_some()
    );
    held.1.notify_one();
    session.when_idle().await;
    // 此时没有活动轮次，单靠队列中原输入绑定的账号仍要拒绝混入新来源。
    assert!(
        call(app, Caller::Desktop, "session.prompt", input)
            .await
            .get("error")
            .is_some()
    );
    assert_eq!(session.inbox().next_turn[0]["source"]["rpcId"], "queue");
}
