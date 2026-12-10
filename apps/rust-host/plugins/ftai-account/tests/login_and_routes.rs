//! 浏览器登录的本机回调与账号模型路由（由 0.12 的 `ftai-account.test.ts` 里 LoginAttempt、FtaiModelRoutes 两组翻译）。

use std::sync::Arc;

use ftai_framework::App;
use ftai_llm::routes::{LLM, ModelDescription, ModelRoutes, ModelTag};
use ftai_plugin_ftai_account::ftai_api::ServerModel;
use ftai_plugin_ftai_account::login::{Locale, LoginAttempt, SignInOutcome, TokenVerdict};
use ftai_plugin_ftai_account::models::{
    FTAI_ROUTE, FtaiModelRoutes, GatewayAuth, configured_default_model, configured_orchestrators,
};
use futures::FutureExt;
use futures::future::BoxFuture;

#[tokio::test]
async fn a_callback_with_a_forged_state_is_rejected_and_cancel_ends_the_attempt() {
    let mut attempt = LoginAttempt::open(
        Locale::EnUs,
        Arc::new(|_token: String| async { TokenVerdict::Accepted }.boxed()),
    )
    .await
    .unwrap();
    let mut redirect = url::Url::parse(&attempt.redirect_uri).unwrap();
    redirect
        .query_pairs_mut()
        .clear()
        .append_pair("state", "forged")
        .append_pair("ft_acc_user_token", "token");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    assert_eq!(
        client.get(redirect).send().await.unwrap().status().as_u16(),
        400
    );
    attempt.cancel();
    assert_eq!(
        attempt.outcome.take().unwrap().await.unwrap(),
        SignInOutcome::Cancelled
    );
}

struct FixedAuth;

impl GatewayAuth for FixedAuth {
    fn token(&self) -> BoxFuture<'static, Option<String>> {
        async { Some("token".to_owned()) }.boxed()
    }
}

fn server_model(id: &str, name: &str, context_window: Option<u32>, responses: bool) -> ServerModel {
    ServerModel {
        id: id.into(),
        name: name.into(),
        max_tokens: None,
        context_window,
        responses,
        tags: Vec::new(),
        description: None,
        images: None,
        reasoning_efforts: None,
    }
}

fn setup() -> (App, Arc<ModelRoutes>, FtaiModelRoutes) {
    let app = App::new();
    let routes = Arc::new(ModelRoutes::default());
    app.context().provide(LLM, routes.clone()).unwrap();
    let models = FtaiModelRoutes::new(
        app.context().child("ftai-account"),
        "https://ftai.example/api/v1/llm".into(),
        Arc::new(FixedAuth),
    );
    (app, routes, models)
}

fn providers(routes: &ModelRoutes) -> Vec<String> {
    routes
        .routes()
        .into_iter()
        .map(|route| route.provider)
        .collect()
}

#[tokio::test]
async fn the_server_decides_image_input_and_unknown_keeps_sending_images() {
    let (_app, routes, models) = setup();
    let unknown = server_model("unknown", "Unknown", None, false);
    let text_only = ServerModel {
        images: Some(false),
        ..server_model("text-only", "Text only", None, false)
    };
    let vision = ServerModel {
        images: Some(true),
        ..server_model("vision", "Vision", None, false)
    };
    models
        .publish(FTAI_ROUTE, vec![unknown, text_only, vision], None)
        .unwrap();
    let images = |id: &str| routes.resolve(FTAI_ROUTE, id).unwrap().model.images;
    assert!(images("unknown"));
    assert!(!images("text-only"));
    assert!(images("vision"));
}

#[tokio::test]
async fn the_picker_profile_only_shows_what_the_server_stated_and_follows_the_list() {
    let (_app, routes, models) = setup();
    let tagged = ServerModel {
        tags: vec![ModelTag::Expensive],
        description: Some(ModelDescription {
            zh_cn: "价格昂贵".into(),
            en_us: "Expensive".into(),
        }),
        images: Some(true),
        ..server_model("tagged", "Tagged", Some(1_000_000), false)
    };
    models
        .publish(
            FTAI_ROUTE,
            vec![tagged, server_model("plain", "Plain", None, false)],
            None,
        )
        .unwrap();
    let profile = routes.profile(FTAI_ROUTE, "tagged").unwrap();
    assert_eq!(profile.tags, [ModelTag::Expensive]);
    assert_eq!(profile.multimodal, Some(true));
    assert_eq!(profile.context_window, Some(1_000_000));
    // 服务端什么都没配：没有资料，也不拿请求用的默认上下文窗口充数
    assert_eq!(routes.profile(FTAI_ROUTE, "plain"), None);
    assert_eq!(
        routes
            .resolve(FTAI_ROUTE, "plain")
            .unwrap()
            .model
            .context_window,
        200_000
    );

    // 清单换了，资料跟着换
    models
        .publish(
            FTAI_ROUTE,
            vec![server_model("tagged", "Tagged", None, false)],
            None,
        )
        .unwrap();
    assert_eq!(routes.profile(FTAI_ROUTE, "tagged"), None);
}

#[tokio::test]
async fn the_account_route_comes_before_providers_registered_earlier() {
    let (app, routes, models) = setup();
    let flash = || {
        vec![server_model(
            "deepseek/deepseek-v4-flash",
            "Flash",
            None,
            false,
        )]
    };
    // 借 FTAI 路由的模型与凭据来源注册一条第三方提供方，再撤下 FTAI：之后 FTAI 比它晚注册
    models.publish(FTAI_ROUTE, flash(), None).unwrap();
    let mut custom = routes.routes().remove(0);
    custom.provider = "my-gateway".into();
    let source = routes
        .resolve(FTAI_ROUTE, "deepseek/deepseek-v4-flash")
        .unwrap()
        .source;
    routes
        .register(&app.context().child("providers"), custom, source)
        .unwrap();
    models.publish(FTAI_ROUTE, Vec::new(), None).unwrap();
    assert_eq!(providers(&routes), ["my-gateway"]);

    // 重新登录、拉回清单后再注册，仍排在最前
    models.publish(FTAI_ROUTE, flash(), None).unwrap();
    assert_eq!(providers(&routes), [FTAI_ROUTE, "my-gateway"]);
}

#[test]
fn the_default_model_config_gives_each_route_its_own_field() {
    let config = serde_json::json!({
        "external_model_id": " deepseek/deepseek-v4-flash ",
    });
    assert_eq!(
        configured_default_model(Some(&config), FTAI_ROUTE).as_deref(),
        Some("deepseek/deepseek-v4-flash")
    );
    // 留空、缺字段、没有这项配置：不给默认模型
    let blank = serde_json::json!({ "external_model_id": "  " });
    assert_eq!(configured_default_model(Some(&blank), FTAI_ROUTE), None);
    assert_eq!(configured_default_model(None, FTAI_ROUTE), None);
}

#[tokio::test]
async fn the_default_model_is_published_with_the_route_and_leaves_with_it() {
    let (_app, routes, models) = setup();
    let flash = || {
        vec![server_model(
            "deepseek/deepseek-v4-flash",
            "Flash",
            None,
            false,
        )]
    };
    models
        .publish(
            FTAI_ROUTE,
            flash(),
            Some("deepseek/deepseek-v4-flash".into()),
        )
        .unwrap();
    let default = routes.default_model().unwrap();
    assert_eq!(
        (default.provider.as_str(), default.model.as_str()),
        (FTAI_ROUTE, "deepseek/deepseek-v4-flash")
    );
    // 刷新时配置拉不到：这一轮不给
    models.publish(FTAI_ROUTE, flash(), None).unwrap();
    assert_eq!(routes.default_model(), None);
    models
        .publish(
            FTAI_ROUTE,
            flash(),
            Some("deepseek/deepseek-v4-flash".into()),
        )
        .unwrap();
    // 撤下路由，默认模型随之没有
    models.publish(FTAI_ROUTE, Vec::new(), None).unwrap();
    assert_eq!(routes.default_model(), None);
}

#[test]
fn the_orchestrator_config_gives_each_route_its_own_list() {
    let config = serde_json::json!({
        "external": [
            { "id": "deep", "name": " Orchestrator (Deep) ",
              "planner": { "model_id": " strong ", "reasoning_effort": "high" },
              "executor": { "model_id": "fast", "reasoning_effort": null } },
            // 缺名字、缺执行模型的项跳过
            { "id": "nameless", "planner": { "model_id": "a" }, "executor": { "model_id": "b" } },
            { "id": "half", "name": "Half", "planner": { "model_id": "a" }, "executor": { "model_id": " " } },
            { "id": "quick", "name": "Quick", "planner": { "model_id": "fast" }, "executor": { "model_id": "fast" } },
        ],
    });
    let pairs = configured_orchestrators(Some(&config), FTAI_ROUTE);
    let ids: Vec<&str> = pairs.iter().map(|entry| entry.id.as_str()).collect();
    assert_eq!(ids, ["deep", "quick"]);
    assert_eq!(pairs[0].name, "Orchestrator (Deep)");
    assert_eq!(pairs[0].planner.model, "strong");
    assert_eq!(pairs[0].planner.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(pairs[0].executor.reasoning_effort, None);
    // 这条路由没配、不是列表、没有这项配置：空
    let flat = serde_json::json!({ "external": { "id": "x" } });
    assert!(configured_orchestrators(Some(&flat), FTAI_ROUTE).is_empty());
    assert!(configured_orchestrators(Some(&serde_json::json!({})), FTAI_ROUTE).is_empty());
    assert!(configured_orchestrators(None, FTAI_ROUTE).is_empty());
}

#[tokio::test]
async fn the_orchestrator_pairs_follow_the_route_and_drop_efforts_the_model_lacks() {
    let (_app, routes, models) = setup();
    let pairs = |effort: &str| {
        configured_orchestrators(
            Some(&serde_json::json!({ "external": [{
                "id": "default", "name": "Orchestrator",
                "planner": { "model_id": "strong", "reasoning_effort": effort },
                "executor": { "model_id": "fast", "reasoning_effort": "high" },
            }] })),
            FTAI_ROUTE,
        )
    };
    // 路由还没注册：什么都不做
    models.set_orchestrators(FTAI_ROUTE, pairs("high"));
    assert!(routes.orchestrators(FTAI_ROUTE).is_empty());

    let list = || {
        vec![
            server_model("strong", "Strong", None, false),
            server_model("fast", "Fast", None, false),
        ]
    };
    models.publish(FTAI_ROUTE, list(), None).unwrap();
    models.set_orchestrators(FTAI_ROUTE, pairs("turbo"));
    let set = routes.orchestrators(FTAI_ROUTE);
    assert_eq!(set.len(), 1);
    // 模型没有的强度不带，有的照给
    assert_eq!(set[0].planner.reasoning_effort, None);
    assert_eq!(set[0].executor.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(
        (
            set[0].planner.model.as_str(),
            set[0].executor.model.as_str()
        ),
        ("strong", "fast")
    );

    // 配置里没有了就撤掉
    models.set_orchestrators(FTAI_ROUTE, Vec::new());
    assert!(routes.orchestrators(FTAI_ROUTE).is_empty());
}

#[tokio::test]
async fn server_max_output_tokens_is_used_without_32k_cap_and_falls_back_when_missing() {
    let (_app, routes, models) = setup();
    let large = ServerModel {
        max_tokens: Some(943_718),
        ..server_model("large", "Large", Some(1_048_576), true)
    };
    let small = ServerModel {
        max_tokens: Some(8_192),
        ..server_model("small", "Small", Some(128_000), false)
    };
    let omitted = server_model("omitted", "Omitted", None, false);
    models
        .publish(FTAI_ROUTE, vec![large, small, omitted], None)
        .unwrap();
    let max_out = |id: &str| {
        routes
            .resolve(FTAI_ROUTE, id)
            .unwrap()
            .model
            .max_output_tokens
    };
    assert_eq!(max_out("large"), 943_718);
    assert_eq!(max_out("small"), 8_192);
    assert_eq!(max_out("omitted"), 32_768);
}

#[tokio::test]
async fn finance_ai_route_uses_dedicated_provider_and_honors_reasoning_efforts() {
    use ftai_plugin_ftai_account::models::FTAI_FINANCE_ROUTE;

    let (_app, routes, models) = setup();
    let fast = ServerModel {
        max_tokens: Some(32_768),
        reasoning_efforts: Some(Vec::new()),
        ..server_model("ftai/ftai-fast", "FtAi Fast", Some(200_000), false)
    };
    let subset = ServerModel {
        reasoning_efforts: Some(vec!["low".into(), "high".into()]),
        ..server_model("ftai/ftai-deep", "FtAi Deep", Some(200_000), false)
    };
    models
        .publish(FTAI_FINANCE_ROUTE, vec![fast, subset], None)
        .unwrap();

    let route = routes
        .routes()
        .into_iter()
        .find(|item| item.provider == FTAI_FINANCE_ROUTE)
        .expect("应注册 ftai-finance-assistant 路由");
    assert_eq!(route.display_name, "ftai-finance-assistant");

    let resolved_fast = routes
        .resolve(FTAI_FINANCE_ROUTE, "ftai/ftai-fast")
        .unwrap()
        .model;
    assert!(resolved_fast.reasoning_efforts.is_empty());
    assert_eq!(resolved_fast.default_reasoning_effort, None);

    let resolved_deep = routes
        .resolve(FTAI_FINANCE_ROUTE, "ftai/ftai-deep")
        .unwrap()
        .model;
    assert_eq!(
        resolved_deep.reasoning_efforts,
        vec!["low".to_owned(), "high".to_owned()]
    );
    assert_eq!(
        resolved_deep.default_reasoning_effort.as_deref(),
        Some("low")
    );
}
