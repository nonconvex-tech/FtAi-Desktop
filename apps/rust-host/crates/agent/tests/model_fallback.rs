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
use ftai_remote::{REMOTE, Remote};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::Value;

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
