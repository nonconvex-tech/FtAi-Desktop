//! Orchestrator 模式的端到端：本地起一个按请求编排回复的模型网关（Chat Completions），核对规划模型交出计划后下一轮
//! 换成执行模型、执行模型交回后回到规划模型，协议段、工具与门禁随阶段变，以及这一轮被停下时不接着自动跑。

use std::sync::{Arc, Mutex};

use axum::Router;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use ftai_agent::engine::{Engine, LiveSession};
use ftai_agent::orchestrator::{Pair, RoleModel, SELECTION_EVENT, model_id};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{
    CompletionsCompat, MaxTokensField, ModelApi, ModelRoute, ModelSpec, RouteCredentials,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{
    CredentialSource, LLM, ModelRoutes, OrchestratorModels, OrchestratorRole, RouteHandle,
};
use ftai_remote::{REMOTE, Remote};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

const PLANNER: &str = "strong";
const EXECUTOR: &str = "fast";
const SESSION: &str = "orchestrator-session";
/// 路由上那一对模型的 id。
const ENTRY: &str = "default";

struct GatewayRoute(String);

impl CredentialSource for GatewayRoute {
    fn credentials(
        &self,
        _provider: &str,
        _api: ftai_ext::ModelApi,
    ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
        let credentials = RouteCredentials {
            base_url: format!("{}/api/v1/llm", self.0),
            api_key: Some("test-token".into()),
            headers: Default::default(),
        };
        async move { Ok(credentials) }.boxed()
    }
}

/// 一次回复：一段正文。
enum Reply {
    Text(&'static str),
}

/// 按第几次请求与请求体决定回复的剧本（只给回复；请求的内容在用例里事后核对，剧本里断言失败不会让用例失败）。
type Script = Box<dyn FnMut(usize, &Value) -> Reply + Send>;

#[derive(Clone)]
struct Gateway {
    requests: Arc<Mutex<Vec<Value>>>,
    script: Arc<Mutex<Script>>,
}

fn sse(chunks: &[Value]) -> String {
    let mut body: String = chunks
        .iter()
        .map(|chunk| format!("data: {chunk}\n\n"))
        .collect();
    body.push_str("data: [DONE]\n\n");
    body
}

async fn completions(State(gateway): State<Gateway>, body: String) -> Response {
    let request: Value = serde_json::from_str(&body).unwrap();
    let index = gateway.requests.lock().unwrap().len();
    let reply = (gateway.script.lock().unwrap())(index, &request);
    gateway.requests.lock().unwrap().push(request);
    match reply {
        Reply::Text(text) => sse(&[
            json!({ "choices": [{ "delta": { "content": text } }] }),
            json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
        ])
        .into_response(),
    }
}

/// Agent 核心加文件工具、计划模式、Goal 与 Orchestrator 的宿主。
struct Host {
    _dir: tempfile::TempDir,
    _app: App,
    engine: Arc<Engine>,
    /// 网关那条路由的句柄：用例里换它配的模型对。
    route: RouteHandle,
}

async fn host(script: Script) -> Host {
    let gateway = Gateway {
        requests: Arc::default(),
        script: Arc::new(Mutex::new(script)),
    };
    let router = Router::new()
        .route("/api/v1/llm/chat/completions", post(completions))
        .with_state(gateway.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let config = EngineConfig {
        data_home: dir.path().join("home"),
        agents_home: dir.path().join("agents"),
        default_cwd: workspace,
        http: ftai_llm::http_client().unwrap(),
    };
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote).unwrap();
    let routes = Arc::new(ModelRoutes::default());
    app.context().provide(LLM, routes.clone()).unwrap();
    let route = routes
        .register(
            &app.context().child("gateway-route"),
            ModelRoute {
                provider: "ftai".into(),
                display_name: "FTAI".into(),
                models: [PLANNER, EXECUTOR].map(model_spec).to_vec(),
            },
            Arc::new(GatewayRoute(url)),
        )
        .unwrap();
    // 这条路由给 Orchestrator 配了一对模型：模型目录里多出它的一项
    let role = |model: &str| OrchestratorRole {
        model: model.into(),
        reasoning_effort: Some("medium".into()),
    };
    route.set_orchestrators(vec![OrchestratorModels {
        id: ENTRY.into(),
        name: "Orchestrator".into(),
        planner: role(PLANNER),
        executor: role(EXECUTOR),
    }]);
    app.register(ftai_agent::remote::plugin(config)).unwrap();
    app.register(ftai_agent::fs::plugin()).unwrap();
    app.register(ftai_agent::fs::tools::plugin()).unwrap();
    app.register(ftai_agent::subagent::plugin()).unwrap();
    app.register(ftai_agent::goal::plugin()).unwrap();
    app.register(ftai_agent::goal::tools::plugin()).unwrap();
    app.register(ftai_agent::orchestrator::plugin()).unwrap();
    let names = [
        "agent",
        "fs",
        "tool-fs",
        "subagent",
        "goal",
        "tool-goal",
        "orchestrator",
    ];
    app.compose(&names.map(|name| (name, Value::Null))).unwrap();
    for name in names {
        assert_eq!(app.settled(name).await.unwrap(), PluginStatus::Active);
    }
    let engine = app.context().get(ENGINE).unwrap();
    Host {
        _dir: dir,
        _app: app,
        engine,
        route,
    }
}

fn model_spec(id: &str) -> ModelSpec {
    ModelSpec {
        id: id.into(),
        name: id.into(),
        api: ModelApi::OpenaiCompletions,
        context_window: 200_000,
        max_output_tokens: 32_768,
        reasoning_efforts: vec!["medium".into()],
        default_reasoning_effort: Some("medium".into()),
        images: true,
        hidden: false,
        reserve_output: false,
        verbosity: None,
        compat: Some(ftai_ext::ModelCompat::Completions(CompletionsCompat {
            supports_developer_role: false,
            supports_store: false,
            max_tokens_field: MaxTokensField::MaxTokens,
            supports_reasoning_effort: true,
        })),
    }
}

fn role(model: &str) -> RoleModel {
    RoleModel {
        provider: "ftai".into(),
        model: model.into(),
        reasoning_effort: Some("medium".into()),
    }
}

fn pair() -> Pair {
    Pair {
        id: ENTRY.into(),
        planner: role(PLANNER),
        executor: role(EXECUTOR),
    }
}

/// 会话最后一次记下的这一对模型；没记过或关掉了为 null。
fn selected(session: &LiveSession) -> Value {
    session
        .events_json()
        .iter()
        .rev()
        .find(|event| event["type"] == SELECTION_EVENT)
        .map_or(Value::Null, |event| event["data"]["pair"].clone())
}

#[tokio::test]
async fn the_mode_needs_an_execution_model_with_a_window_no_smaller_and_no_goal() {
    let host = host(Box::new(|_, _| Reply::Text("ok"))).await;
    let session = host.engine.create(SESSION, None).await.unwrap();
    let unknown = Pair {
        id: ENTRY.into(),
        planner: role(PLANNER),
        executor: role("missing"),
    };
    assert!(
        host.engine
            .select_orchestrator(&session, Some(&unknown))
            .is_err()
    );
    assert_eq!(selected(&session), Value::Null);

    host.engine
        .select_orchestrator(&session, Some(&pair()))
        .unwrap();
    assert_eq!(selected(&session), serde_json::to_value(pair()).unwrap());
    // 关掉之后撤下这个模式的组合
    host.engine.select_orchestrator(&session, None).unwrap();
    assert_eq!(selected(&session), Value::Null);
}

#[tokio::test]
async fn a_route_offers_every_usable_pair_as_its_own_entry() {
    let host = host(Box::new(|_, _| Reply::Text("ok"))).await;
    let entry = |id: &str, name: &str, planner: &str, executor: &str| OrchestratorModels {
        id: id.into(),
        name: name.into(),
        planner: OrchestratorRole {
            model: planner.into(),
            reasoning_effort: None,
        },
        executor: OrchestratorRole {
            model: executor.into(),
            reasoning_effort: None,
        },
    };
    host.route.set_orchestrators(vec![
        entry("deep", "Orchestrator (Deep)", PLANNER, EXECUTOR),
        // 执行模型不在清单里的不提供；id 重复的只算第一个
        entry("broken", "Broken", PLANNER, "missing"),
        entry("deep", "Duplicate", EXECUTOR, EXECUTOR),
        entry("quick", "Orchestrator (Quick)", EXECUTOR, EXECUTOR),
    ]);
    let catalog = serde_json::to_value(host.engine.model_catalog()).unwrap();
    let offered: Vec<(String, String)> = catalog["providers"][0]["models"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|model| model.get("orchestrator").is_some())
        .map(|model| {
            (
                model["id"].as_str().unwrap().to_owned(),
                model["name"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    assert_eq!(
        offered,
        [
            (model_id("deep"), "Orchestrator (Deep)".to_owned()),
            (model_id("quick"), "Orchestrator (Quick)".to_owned()),
        ]
    );

    // 选第二项：会话记下的是那一对，会话目录里选着的也是那一项；不提供的那一项选不了
    let session = host.engine.create(SESSION, None).await.unwrap();
    host.engine
        .select_model(&session, "ftai", &model_id("quick"), None)
        .unwrap();
    assert_eq!(selected(&session)["id"], "quick");
    assert_eq!(selected(&session)["planner"]["model"], EXECUTOR);
    let row = serde_json::to_value(&host.engine.catalog()[0]).unwrap();
    assert_eq!(row["model"]["model"], model_id("quick"));
    assert!(
        host.engine
            .select_model(&session, "ftai", &model_id("broken"), None)
            .is_err()
    );
    assert_eq!(selected(&session)["id"], "quick");
}
