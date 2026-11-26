//! 第三方提供方的换算，由 0.12 `import-providers.test.ts` 的「第三方提供方的换算」翻译（写路由的那一类等 providers 的进程内服务）。

use ftai_plugin_importer::providers::{
    CustomRoute, PiAiApi, ProviderPlan, custom_route_id, plan_provider,
};
use ftai_plugin_providers::profile::{Profile, ProviderModel};
use serde_json::{Value, json};

fn provider(fields: Value) -> Value {
    let mut provider = json!({
        "name": "My GW", "baseUrl": "https://gw.example/v1", "keyType": "chat_completions", "supportsWebsockets": false,
        "apiKey": "sk-test", "models": [{ "id": "m1", "name": "M1", "contextWindow": 128000, "maxTokens": 8192 }],
    });
    for (key, value) in fields.as_object().unwrap() {
        provider[key] = value.clone();
    }
    provider
}

#[test]
fn protocol_address_and_models_are_copied() {
    // 不是正整数的上限不写，重复的模型取第一个；key 只引用凭据名
    let plan = plan_provider(
        "My GW",
        &provider(json!({
            "keyType": "responses",
            "models": [{ "id": " m1 ", "name": "", "contextWindow": 0, "maxTokens": 1.5 }, { "id": "m1", "name": "dup" }, { "id": "" }, "x"],
        })),
    );
    let id = custom_route_id("My GW", PiAiApi::Responses);
    assert!(
        id.starts_with("custom-")
            && id.len() == 15
            && id[7..].bytes().all(|byte| byte.is_ascii_hexdigit())
    );
    assert_eq!(
        plan,
        Ok(ProviderPlan {
            api_key: Some("sk-test".into()),
            routes: vec![CustomRoute {
                profile: Profile {
                    display_name: Some("My GW".into()),
                    api: Some("openai-responses".into()),
                    base_url: Some("https://gw.example/v1".into()),
                    base_urls: Default::default(),
                    api_key_env: Some(format!("{}_API_KEY", id.to_uppercase().replace('-', "_"))),
                    models: vec![ProviderModel {
                        id: "m1".into(),
                        name: None,
                        context_window: None,
                        max_tokens: None,
                        images: None,
                        reasoning: None,
                        api: None
                    }],
                    headers: Default::default(),
                    unsupported: Default::default(),
                },
                id,
            }],
        })
    );
    // 写进 llm-pi-ai 的形状同新版设置页
    let routes = plan_provider("My GW", &provider(json!({}))).unwrap().routes;
    assert_eq!(
        serde_json::to_value(&routes[0].profile).unwrap(),
        json!({
            "displayName": "My GW", "api": "openai-completions", "baseURL": "https://gw.example/v1",
            "apiKeyEnv": format!("{}_API_KEY", routes[0].id.to_uppercase().replace('-', "_")),
            "models": [{ "id": "m1", "name": "M1", "contextWindow": 128000, "maxTokens": 8192 }],
        })
    );
}

#[test]
fn models_with_another_protocol_get_their_own_route() {
    // 第二条名称加协议名；所有模型都换了协议时只有一条、用原名称
    let summary = |plan: ProviderPlan| -> Vec<(String, String, Vec<String>)> {
        plan.routes
            .into_iter()
            .map(|route| {
                (
                    route.profile.display_name.unwrap(),
                    route.profile.api.unwrap(),
                    route
                        .profile
                        .models
                        .into_iter()
                        .map(|model| model.id)
                        .collect(),
                )
            })
            .collect()
    };
    let split = plan_provider(
        "GW",
        &provider(json!({ "models": [{ "id": "chat" }, { "id": "resp", "wireApi": "responses" }, { "id": "odd", "wireApi": "websocket" }] })),
    )
    .unwrap();
    assert_eq!(
        summary(split),
        [
            (
                "GW".to_owned(),
                "openai-completions".to_owned(),
                vec!["chat".to_owned(), "odd".to_owned()]
            ),
            (
                "GW (Responses)".to_owned(),
                "openai-responses".to_owned(),
                vec!["resp".to_owned()]
            ),
        ]
    );
    let moved = plan_provider(
        "GW",
        &provider(json!({ "models": [{ "id": "resp", "wireApi": "responses" }] })),
    )
    .unwrap();
    assert_eq!(
        summary(moved),
        [(
            "GW".to_owned(),
            "openai-responses".to_owned(),
            vec!["resp".to_owned()]
        )]
    );
}

#[test]
fn what_the_new_settings_cannot_build_is_not_imported() {
    // 协议认不出、地址不是 http(s)、没有模型
    assert_eq!(
        plan_provider("GW", &provider(json!({ "keyType": "anthropic" }))),
        Err("provider-protocol-unsupported")
    );
    assert_eq!(
        plan_provider("GW", &provider(json!({ "baseUrl": "gw.example" }))),
        Err("provider-base-url-invalid")
    );
    assert_eq!(
        plan_provider("GW", &provider(json!({ "models": [] }))),
        Err("provider-no-models")
    );
}

#[test]
fn route_ids_match_the_typescript_importer() {
    // 0.12 的 customRouteId 算出的值
    assert_eq!(
        custom_route_id("My GW", PiAiApi::Responses),
        "custom-39b623e9"
    );
    assert_eq!(
        custom_route_id("GW", PiAiApi::Completions),
        "custom-25d92c76"
    );
}
