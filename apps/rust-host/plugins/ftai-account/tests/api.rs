//! 账号服务与 FTAI 服务端的接口（由 0.12 的 `packages/plugins/ftai-account/tests/ftai-account.test.ts` 里 AccountApi、FtaiApi、
//! parseModelList、publicSession 各组翻译）。0.12 替换全局 fetch，这里经本机假服务器走真实的 HTTP。
//! FormData（multipart）那一项随反馈插件迁到 TS 插件进程补上（`request_sends_multipart_bodies`）。

mod common;

use common::{Reply, Server, dead_url};
use ftai_ext::Verbosity;
use ftai_llm::routes::{ModelDescription, ModelTag};
use ftai_plugin_ftai_account::account_api::{AccountApi, VerifiedUser};
use ftai_plugin_ftai_account::ftai_api::{
    FormPart, FtaiApi, FtaiRequestInit, RequestBody, ServerModel, WebSearchHit, parse_model_list,
};
use ftai_plugin_ftai_account::http::Clients;
use ftai_plugin_ftai_account::models::spec;
use ftai_plugin_ftai_account::types::{
    CreditDirection, CreditOverviewQuery, CreditRecordsQuery, CreditSource, FtaiCompany,
    FtaiSession, FtaiUser,
};
use ftai_remote::ErrorCategory;
use serde_json::{Map, Value, json};

fn user(id: &str) -> FtaiUser {
    FtaiUser {
        id: id.into(),
        name: "A".into(),
        email: "a@example.com".into(),
        avatar: None,
        signature: None,
        active_company_id: None,
        available_companies: Vec::new(),
    }
}

#[test]
fn the_public_session_drops_the_token() {
    let session = FtaiSession {
        token: "secret".into(),
        user: user("u1"),
        internal: true,
    };
    let public = serde_json::to_value(session.public()).unwrap();
    assert_eq!(
        public,
        json!({ "user": serde_json::to_value(user("u1")).unwrap(), "internal": true })
    );
    assert!(!public.to_string().contains("secret"));
}

mod account_api {
    use super::*;

    #[tokio::test]
    async fn maps_the_current_user_and_keeps_the_rotated_token() {
        let server = Server::start(|_| {
            Reply::json(
                200,
                json!({
                    "code": 0,
                    "data": {
                        "id": 42,
                        "name": " ",
                        "email": "a@example.com",
                        "avatar_url": "/avatars/a.png",
                        "signature": null,
                        "token": "rotated",
                        "context": { "active_company_id": "0" },
                        "available_companies": [{ "id": "0", "name": null, "avatar_url": "//cdn.example/c.png" }, { "id": 7 }],
                    },
                }),
            )
        })
        .await;
        let api = AccountApi::new(server.url.clone(), Clients::direct());
        assert_eq!(
            api.current_user("old").await.unwrap(),
            Some(VerifiedUser {
                token: "rotated".into(),
                user: FtaiUser {
                    id: "42".into(),
                    name: "a@example.com".into(),
                    email: "a@example.com".into(),
                    avatar: Some(format!("{}/avatars/a.png", server.url)),
                    signature: None,
                    active_company_id: Some("0".into()),
                    // 公司 id 必须是字符串；名字缺失时回落到 id
                    available_companies: vec![FtaiCompany {
                        id: "0".into(),
                        name: "0".into(),
                        avatar: Some("https://cdn.example/c.png".into()),
                    }],
                },
            })
        );
        let request = &server.taken()[0];
        assert_eq!(request.target, "/api/v1/user/current");
        assert_eq!(request.headers["authorization"], "Bearer old");
    }

    #[tokio::test]
    async fn treats_401_as_an_invalid_token_and_other_failures_as_errors() {
        let server = Server::start(|_| Reply::text(401, "")).await;
        let api = AccountApi::new(server.url.clone(), Clients::direct());
        assert_eq!(api.current_user("t").await.unwrap(), None);

        server.respond(|_| {
            Reply::json(
                200,
                json!({ "code": 500, "data": null, "message": "服务繁忙" }),
            )
        });
        let error = api.current_user("t").await.unwrap_err();
        assert_eq!(error.code, "ftai-account/rejected");
        assert_eq!(error.category(), Some(ErrorCategory::Server));
        assert_eq!(error.details.unwrap()["message"], "服务繁忙");

        let dead = AccountApi::new(dead_url().await, Clients::direct());
        let error = dead.current_user("t").await.unwrap_err();
        assert_eq!(error.code, "ftai-account/unreachable");
        assert_eq!(error.category(), Some(ErrorCategory::Offline));
    }

    #[tokio::test]
    async fn sends_the_company_id_as_a_number_or_null_for_personal_mode() {
        let server = Server::start(|_| {
            Reply::json(
                200,
                json!({ "id": "1", "context": { "active_company_id": null } }),
            )
        })
        .await;
        let api = AccountApi::new(server.url.clone(), Clients::direct());
        api.switch_company("t", Some("12")).await.unwrap();
        api.switch_company("t", None).await.unwrap();
        let bodies: Vec<String> = server
            .taken()
            .into_iter()
            .map(|request| request.body)
            .collect();
        assert_eq!(bodies, [r#"{"company_id":12}"#, r#"{"company_id":null}"#]);
    }
}

mod ftai_api {
    use super::*;

    #[tokio::test]
    async fn system_config_is_returned_as_is_null_when_missing_with_the_token_only_when_signed_in()
    {
        // 配置值本身就形如信封时也不拆：这个接口的响应不包信封
        let server = Server::start(|_| Reply::json(200, json!({ "code": 1, "data": "x" }))).await;
        let api = FtaiApi::new(server.url.clone(), Clients::direct());
        assert_eq!(
            api.system_config("desktop:guardian:approval-model", None)
                .await
                .unwrap(),
            Some(json!({ "code": 1, "data": "x" }))
        );
        api.system_config("k", Some("token")).await.unwrap();
        let seen: Vec<(String, Option<String>)> = server
            .taken()
            .into_iter()
            .map(|request| {
                (
                    request.target,
                    request.headers.get("authorization").cloned(),
                )
            })
            .collect();
        assert_eq!(
            seen,
            [
                (
                    "/api/v1/system/configs/desktop%3Aguardian%3Aapproval-model".to_owned(),
                    None
                ),
                (
                    "/api/v1/system/configs/k".to_owned(),
                    Some("Bearer token".to_owned())
                ),
            ]
        );
        server.respond(|_| Reply::text(404, ""));
        assert_eq!(api.system_config("k", None).await.unwrap(), None);
        server.respond(|_| Reply::text(502, ""));
        assert_eq!(
            api.system_config("k", None).await.unwrap_err().code,
            "ftai-account/rejected"
        );
    }

    #[tokio::test]
    async fn request_adds_login_headers_and_refuses_redirects_only_with_a_token() {
        let server = Server::start(|_| Reply::json(200, json!({}))).await;
        let api = FtaiApi::new(format!("{}/prefix", server.url), Clients::direct());
        api.request(
            "/api/v1/x?q=1",
            Some("token"),
            FtaiRequestInit {
                method: Some(reqwest::Method::POST),
                body: Some(RequestBody::Json(json!({ "a": 1 }))),
                ..FtaiRequestInit::default()
            },
        )
        .await
        .unwrap();
        api.request("/api/v1/y", None, FtaiRequestInit::default())
            .await
            .unwrap();
        let requests = server.taken();
        assert_eq!(requests[0].target, "/prefix/api/v1/x?q=1");
        assert_eq!(requests[0].method, "POST");
        assert_eq!(requests[0].body, r#"{"a":1}"#);
        assert_eq!(requests[0].headers["x-token-user-auth"], "token");
        assert_eq!(requests[0].headers["content-type"], "application/json");
        assert_eq!(requests[1].method, "GET");
        assert!(!requests[1].headers.contains_key("authorization"));

        // 自定义的登录头在跨站跳转时不会被剥掉，跟过去就把令牌交给了别处：带令牌时跳转按不可达
        server.respond(|_| Reply {
            status: 302,
            headers: vec![("location".into(), "https://elsewhere.example/".into())],
            body: String::new(),
        });
        assert_eq!(
            api.request("/api/v1/x", Some("token"), FtaiRequestInit::default())
                .await
                .unwrap_err()
                .code,
            "ftai-account/unreachable"
        );
    }

    #[tokio::test]
    async fn request_sends_multipart_bodies() {
        let server = Server::start(|_| Reply::json(200, json!({}))).await;
        let api = FtaiApi::new(server.url.clone(), Clients::direct());
        let form = |content_type: &str| FtaiRequestInit {
            method: Some(reqwest::Method::POST),
            body: Some(RequestBody::Form(vec![
                FormPart::Text {
                    name: "kind".into(),
                    value: "image".into(),
                },
                FormPart::File {
                    name: "file".into(),
                    file_name: "a.png".into(),
                    content_type: content_type.into(),
                    bytes: b"png-bytes".to_vec(),
                },
            ])),
            ..FtaiRequestInit::default()
        };
        api.request("/api/v1/upload", Some("token"), form("image/png"))
            .await
            .unwrap();
        let request = &server.taken()[0];
        let boundary = request.headers["content-type"]
            .strip_prefix("multipart/form-data; boundary=")
            .unwrap();
        assert!(request.body.starts_with(&format!("--{boundary}\r\n")));
        assert!(request.body.contains("name=\"kind\"\r\n\r\nimage\r\n"));
        assert!(request.body.contains(
            "name=\"file\"; filename=\"a.png\"\r\nContent-Type: image/png\r\n\r\npng-bytes\r\n"
        ));
        assert_eq!(request.headers["x-token-user-auth"], "token");

        // 媒体类型不合法时不发出去
        assert_eq!(
            api.request("/api/v1/upload", Some("token"), form("not a type"))
                .await
                .unwrap_err()
                .code,
            "ftai-account/invalid-request"
        );
        assert!(server.taken().is_empty());
    }

    #[tokio::test]
    async fn request_reports_network_failures_and_leaves_the_status_to_the_caller() {
        let dead = FtaiApi::new(dead_url().await, Clients::direct());
        assert_eq!(
            dead.request("/api/v1/x", Some("token"), FtaiRequestInit::default())
                .await
                .unwrap_err()
                .code,
            "ftai-account/unreachable"
        );
        let server = Server::start(|_| Reply::text(404, "")).await;
        let api = FtaiApi::new(server.url.clone(), Clients::direct());
        assert_eq!(
            api.request("/api/v1/x", Some("token"), FtaiRequestInit::default())
                .await
                .unwrap()
                .status()
                .as_u16(),
            404
        );
    }

    #[tokio::test]
    async fn quota_and_joined_companies_are_returned_as_sent() {
        let server =
            Server::start(|_| Reply::json(200, json!({ "account_kind": "individual" }))).await;
        let api = FtaiApi::new(server.url.clone(), Clients::direct());
        assert_eq!(
            api.quota("token").await.unwrap(),
            json!({ "account_kind": "individual" })
        );
        assert_eq!(
            api.joined_companies("token").await.unwrap(),
            json!({ "account_kind": "individual" })
        );
        let targets: Vec<String> = server
            .taken()
            .into_iter()
            .map(|request| request.target)
            .collect();
        assert_eq!(
            targets,
            ["/api/v1/usage/ai-token", "/api/v1/team/joined_companies"]
        );
    }

    #[tokio::test]
    async fn quota_treats_401_and_403_as_signed_out_and_companies_only_401() {
        let server = Server::start(|_| Reply::text(403, "")).await;
        let api = FtaiApi::new(server.url.clone(), Clients::direct());
        assert_eq!(
            api.quota("token").await.unwrap_err().code,
            "ftai-account/signed-out"
        );
        assert_eq!(
            api.joined_companies("token").await.unwrap_err().code,
            "ftai-account/rejected"
        );
        server.respond(|_| Reply::text(401, ""));
        assert_eq!(
            api.joined_companies("token").await.unwrap_err().code,
            "ftai-account/signed-out"
        );
        server.respond(|_| Reply::json(500, json!({ "msg": "busy" })));
        let error = api.quota("token").await.unwrap_err();
        assert_eq!(error.code, "ftai-account/rejected");
        assert_eq!(error.category(), Some(ErrorCategory::Server));
        assert_eq!(error.details.unwrap()["message"], "busy");
    }

    #[tokio::test]
    async fn credit_records_send_the_filters_and_only_treat_401_as_signed_out() {
        let page = json!({ "list": [], "total": 0 });
        let sent = page.clone();
        let server = Server::start(move |_| Reply::json(200, sent.clone())).await;
        let api = FtaiApi::new(server.url.clone(), Clients::direct());
        let query = CreditRecordsQuery {
            direction: None,
            source: None,
            page: 1,
            page_size: 20,
            start: "2026-11-26T00:00:00+08:00".into(),
            end: "2026-12-25T06:00:00Z".into(),
        };
        assert_eq!(api.credit_records("token", &query).await.unwrap(), page);
        api.credit_records(
            "token",
            &CreditRecordsQuery {
                direction: Some(CreditDirection::Expense),
                source: Some(CreditSource::ApiKey),
                page: 2,
                ..query.clone()
            },
        )
        .await
        .unwrap();
        let targets: Vec<String> = server
            .taken()
            .into_iter()
            .map(|request| request.target)
            .collect();
        // 时区里的「+」不转义会被服务端读成空格
        assert_eq!(
            targets,
            [
                "/api/v1/usage/credits/records?p=1&page_size=20&start=2026-11-26T00%3A00%3A00%2B08%3A00&end=2026-12-25T06%3A00%3A00Z",
                "/api/v1/usage/credits/records?p=2&page_size=20&start=2026-11-26T00%3A00%3A00%2B08%3A00&end=2026-12-25T06%3A00%3A00Z&direction=expense&source=api_key",
            ]
        );
        for (status, code) in [
            (401, "ftai-account/signed-out"),
            (403, "ftai-account/rejected"),
            (400, "ftai-account/rejected"),
        ] {
            server.respond(move |_| Reply::text(status, ""));
            assert_eq!(
                api.credit_records("token", &query).await.unwrap_err().code,
                code,
                "HTTP {status}"
            );
        }
    }

    /// 合计按周分桶查：按天分桶服务端只给查 92 天，记录能查 366 天。
    #[tokio::test]
    async fn credit_overview_covers_the_same_span_as_the_records() {
        let server =
            Server::start(|_| Reply::json(200, json!({ "summary": { "credits": "3" } }))).await;
        let api = FtaiApi::new(server.url.clone(), Clients::direct());
        let query = CreditOverviewQuery {
            source: None,
            start: "2026-01-01T00:00:00Z".into(),
            end: "2026-12-25T06:00:00Z".into(),
        };
        api.credit_overview("token", &query).await.unwrap();
        api.credit_overview(
            "token",
            &CreditOverviewQuery {
                source: Some(CreditSource::Desktop),
                ..query
            },
        )
        .await
        .unwrap();
        let targets: Vec<String> = server
            .taken()
            .into_iter()
            .map(|request| request.target)
            .collect();
        assert_eq!(
            targets,
            [
                "/api/v1/usage/credits/overview?granularity=week&start=2026-01-01T00%3A00%3A00Z&end=2026-12-25T06%3A00%3A00Z",
                "/api/v1/usage/credits/overview?granularity=week&start=2026-01-01T00%3A00%3A00Z&end=2026-12-25T06%3A00%3A00Z&source=desktop",
            ]
        );
    }

    #[tokio::test]
    async fn tracking_posts_the_platform_and_the_version_when_known() {
        let server = Server::start(|_| Reply::text(200, "")).await;
        let api = FtaiApi::new(server.url.clone(), Clients::direct());
        let mut properties = Map::new();
        properties.insert("feature_key".into(), Value::from("ai_chat"));
        assert!(
            api.track("token", "feature.enter", &properties, Some("0.12.0"))
                .await
                .unwrap()
        );
        api.track("token", "feature.enter", &Map::new(), None)
            .await
            .unwrap();
        let requests = server.taken();
        assert_eq!(requests[0].target, "/api/v1/event");
        let bodies: Vec<Value> = requests
            .iter()
            .map(|request| serde_json::from_str(&request.body).unwrap())
            .collect();
        assert_eq!(
            bodies,
            [
                json!({ "event": "feature.enter", "platform": "desktop", "app_version": "0.12.0", "properties": { "feature_key": "ai_chat" } }),
                json!({ "event": "feature.enter", "platform": "desktop", "properties": {} }),
            ]
        );
        server.respond(|_| Reply::text(401, ""));
        assert!(
            !api.track("token", "feature.enter", &Map::new(), None)
                .await
                .unwrap()
        );
    }

    // 用例翻译自旧版 ftai-api/src/endpoint/llm_web_search.rs 的测试
    #[tokio::test]
    async fn web_search_posts_the_query_and_limit_with_login_headers() {
        let server = Server::start(|_| {
            Reply::json(
                200,
                json!({ "results": [{ "title": "A", "site_name": "Site", "url": "https://a.example", "content": "text" }, { "url": "https://b.example" }, "junk"] }),
            )
        })
        .await;
        let api = FtaiApi::new(server.url.clone(), Clients::direct());
        let hit = |title: &str, site_name: &str, url: &str, content: &str| WebSearchHit {
            title: title.into(),
            site_name: site_name.into(),
            url: url.into(),
            content: content.into(),
        };
        assert_eq!(
            api.web_search("token", "deepseek", Some(5)).await.unwrap(),
            [
                hit("A", "Site", "https://a.example", "text"),
                hit("", "", "https://b.example", "")
            ]
        );
        api.web_search("token", "q", None).await.unwrap();
        let requests = server.taken();
        assert_eq!(requests[0].target, "/api/v1/llm/web_search");
        assert_eq!(requests[0].method, "POST");
        assert_eq!(requests[0].headers["x-token-user-auth"], "token");
        assert_eq!(
            serde_json::from_str::<Value>(&requests[0].body).unwrap(),
            json!({ "query": "deepseek", "limit": 5 })
        );
        assert_eq!(
            serde_json::from_str::<Value>(&requests[1].body).unwrap(),
            json!({ "query": "q" })
        );
    }

    #[tokio::test]
    async fn web_search_maps_401_and_server_messages() {
        let server = Server::start(|_| Reply::text(401, "")).await;
        let api = FtaiApi::new(server.url.clone(), Clients::direct());
        assert_eq!(
            api.web_search("token", "q", None).await.unwrap_err().code,
            "ftai-account/signed-out"
        );
        server.respond(|_| {
            Reply::json(
                503,
                json!({ "error": { "message": "quota exceeded", "code": "quota" } }),
            )
        });
        let error = api.web_search("token", "q", None).await.unwrap_err();
        assert_eq!(error.code, "ftai-account/rejected");
        assert_eq!(error.category(), Some(ErrorCategory::Server));
        assert_eq!(error.details.unwrap()["message"], "quota exceeded");
    }

    #[tokio::test]
    async fn web_search_without_a_results_list_is_invalid_and_an_empty_list_is_no_results() {
        let server = Server::start(|_| Reply::text(200, "")).await;
        let api = FtaiApi::new(server.url.clone(), Clients::direct());
        for body in [
            "",
            "{}",
            r#"{"results":null}"#,
            r#"{"data":{"results":[]}}"#,
            "[]",
        ] {
            server.respond(move |_| Reply::text(200, body));
            assert_eq!(
                api.web_search("token", "q", None).await.unwrap_err().code,
                "ftai-account/invalid-response",
                "{body}"
            );
        }
        server.respond(|_| Reply::json(200, json!({ "results": [] })));
        assert!(api.web_search("token", "q", None).await.unwrap().is_empty());
    }
}

#[test]
fn model_lists_accept_nesting_and_drop_duplicates_and_entries_without_an_id() {
    let model = |id: &str,
                 name: &str,
                 max_tokens: Option<u32>,
                 context_window: Option<u32>,
                 responses: bool| ServerModel {
        id: id.into(),
        name: name.into(),
        max_tokens,
        context_window,
        responses,
        tags: Vec::new(),
        description: None,
        images: None,
        reasoning_efforts: None,
    };
    assert_eq!(
        parse_model_list(&json!({
            "data": {
                "models": [
                    "plain",
                    { "id": "a", "display_name": "A", "max_output_tokens": 8192.5, "context_length": 128000, "max_tokens": 1 },
                    { "id": "a", "name": "duplicate" },
                    { "name": "no id" },
                    { "id": "r", "wire_api": "responses", "contextWindow": -1 },
                ],
            },
        })),
        [
            model("plain", "plain", None, None, false),
            model("a", "A", Some(8192), Some(128000), false),
            model("r", "r", None, None, true),
        ]
    );
}

#[test]
fn gpt_on_the_responses_api_defaults_to_short_replies() {
    let models = parse_model_list(&json!({
        "data": [
            { "id": "managed-ext/openai/gpt-6.3-astra", "wire_api": "responses" },
            { "id": "ftai/gpt-6.3-astra" },
            { "id": "deepseek-v4.1-flash", "wire_api": "responses" },
        ],
    }));
    let verbosity: Vec<_> = models.iter().map(|model| spec(model).verbosity).collect();
    assert_eq!(verbosity, [Some(Verbosity::Low), None, None]);
}

#[test]
fn model_lists_carry_the_picker_metadata_and_drop_what_this_version_cannot_show() {
    let models = parse_model_list(&json!({
        "data": [
            {
                "id": "full",
                "tags": ["recommended", "brand_new", "expensive", "beta", 1],
                "description_zh": " 价格昂贵 ",
                "description_en": " Expensive ",
                "supports_image_input": false,
            },
            { "id": "only-chinese", "description_zh": "只有中文", "supports_image_input": "yes" },
            { "id": "empty-english", "description_zh": "中文", "description_en": " " },
            { "id": "plain" },
        ],
    }));
    assert_eq!(
        models[0].tags,
        [ModelTag::Recommended, ModelTag::Expensive, ModelTag::Beta]
    );
    assert_eq!(
        models[0].description,
        Some(ModelDescription {
            zh_cn: "价格昂贵".into(),
            en_us: "Expensive".into(),
        })
    );
    assert_eq!(models[0].images, Some(false));
    // 缺一种语言就都不显示；类型不对的能力按没有配置
    assert_eq!(models[1].description, None);
    assert_eq!(models[1].images, None);
    assert_eq!(models[2].description, None);
    assert!(models[3].tags.is_empty());
    assert_eq!(models[3].images, None);
}

#[test]
fn model_lists_preserve_reasoning_efforts_distinction() {
    let models = parse_model_list(&json!({
        "data": [
            { "id": "omitted" },
            { "id": "disabled", "reasoning_efforts": [] },
            { "id": "subset", "reasoning_efforts": ["low", "high", "low", " "] },
        ],
    }));
    assert_eq!(models[0].reasoning_efforts, None);
    assert_eq!(models[1].reasoning_efforts, Some(Vec::new()));
    assert_eq!(
        models[2].reasoning_efforts,
        Some(vec!["low".to_owned(), "high".to_owned()])
    );
}
