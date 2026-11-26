//! 设置页的四个方法经宿主协议走一遍：发现模型、保存（新建与编辑）、列出、删除；核对 profile 补丁、凭据文件与注册的路由。
//! 另有导入器用的进程内服务：按给定 id 建路由；设置之外改了配置时当场重新注册。

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::routing::get;
use ftai_ext::ModelApi;
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_remote::{REMOTE, Remote, serve_connection};
use serde_json::{Value, json};
use tokio::sync::mpsc;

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

struct Client {
    next_id: u64,
    to_host: mpsc::UnboundedSender<String>,
    from_host: mpsc::UnboundedReceiver<String>,
}

impl Client {
    fn connect(remote: Arc<Remote>) -> Client {
        let (to_host, incoming) = mpsc::unbounded_channel();
        let (outgoing, from_host) = mpsc::unbounded_channel();
        tokio::spawn(serve_connection(remote, Lines(incoming), outgoing));
        Client {
            next_id: 1,
            to_host,
            from_host,
        }
    }

    /// 调用一个方法，返回 `result` 或 `error`。
    async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.next_id;
        self.next_id += 1;
        self.to_host
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        // 给足：进程里头一次用到系统配置（发现模型时建 HTTP 客户端、读系统代理）时，CoreFoundation 要列一遍测试二进制
        // 所在的目录，判断它在不在 bundle 里；`target/debug/deps` 攒到上百万个条目时这一下要好几秒
        let frame = tokio::time::timeout(Duration::from_secs(60), self.from_host.recv())
            .await
            .unwrap()
            .unwrap();
        let frame: Value = serde_json::from_str(&frame).unwrap();
        assert_eq!(frame["id"], id);
        match frame.get("error") {
            Some(error) => Err(error.clone()),
            None => Ok(frame["result"].clone()),
        }
    }
}

/// 假的提供方：`/v1/models` 回两个模型，记下收到的 Authorization。
async fn start_provider() -> (String, Arc<Mutex<Vec<String>>>) {
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let app = Router::new()
        .route(
            "/v1/models",
            get(
                |State(seen): State<Arc<Mutex<Vec<String>>>>, headers: HeaderMap| async move {
                    let auth = headers
                        .get("authorization")
                        .and_then(|value| value.to_str().ok())
                        .unwrap_or_default()
                        .to_owned();
                    seen.lock().unwrap().push(auth);
                    axum::Json(json!({ "object": "list", "data": [
                    { "id": "model-a", "context_window": 64000 },
                    { "id": "model-b", "display_name": "Model B" },
                ] }))
                },
            ),
        )
        .with_state(seen.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, seen)
}

async fn host(home: &Path) -> (App, Arc<Remote>, Arc<ModelRoutes>) {
    let app = App::new();
    let remote = Arc::new(Remote::default());
    let routes = Arc::new(ModelRoutes::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    app.context().provide(LLM, routes.clone()).unwrap();
    app.register(ftai_plugin_credentials_keyring::file::plugin())
        .unwrap();
    app.register(ftai_plugin_providers::plugin()).unwrap();
    app.compose(&[
        ("credentials-file", json!({ "home": home })),
        ("providers", json!({ "home": home })),
    ])
    .unwrap();
    for name in ["credentials-file", "providers"] {
        assert_eq!(
            app.settled(name).await.unwrap(),
            PluginStatus::Active,
            "{name}"
        );
    }
    (app, remote, routes)
}

#[tokio::test]
async fn settings_page_round_trip() {
    let home = tempfile::tempdir().unwrap();
    let (url, seen) = start_provider().await;
    let (_app, remote, routes) = host(home.path()).await;
    let mut client = Client::connect(remote);

    // 发现模型：带上填的 key
    let models = client
        .call(
            "providers.discover",
            json!({ "api": "openai-responses", "baseUrl": url, "apiKey": " sk-new " }),
        )
        .await
        .unwrap();
    assert_eq!(
        models,
        json!([{ "id": "model-a", "name": "model-a", "contextWindow": 64000 }, { "id": "model-b", "name": "Model B" }])
    );
    assert_eq!(seen.lock().unwrap().last().unwrap(), "Bearer sk-new");

    // 新建：key 进凭据文件，路由写进 profile 并注册
    let id = client
        .call(
            "providers.save",
            json!({ "displayName": "测试网关", "endpoints": [{ "api": "openai-responses", "baseUrl": url }], "apiKey": "sk-new",
                    "models": [{ "id": "model-a", "name": "model-a", "contextWindow": 64000 }] }),
        )
        .await
        .unwrap();
    let id = id.as_str().unwrap().to_owned();
    assert!(
        id.starts_with("custom-") && id.len() == "custom-".len() + 8,
        "{id}"
    );
    let key_ref = format!("{}_API_KEY", id.to_uppercase().replace('-', "_"));
    let credentials = std::fs::read_to_string(home.path().join(".credentials.yaml")).unwrap();
    assert!(credentials.contains(&key_ref) && credentials.contains("sk-new"));
    let patch =
        std::fs::read_to_string(home.path().join("profiles/ftai/cordis.patch.yml")).unwrap();
    assert!(patch.contains("- id: llm-pi-ai\n"), "{patch}");
    assert!(patch.contains(&format!("apiKeyEnv: {key_ref}")), "{patch}");
    let resolved = routes.resolve(&id, "model-a").unwrap();
    assert_eq!(resolved.model.context_window, 64_000);
    let request = resolved
        .source
        .credentials(&id, resolved.model.api)
        .await
        .unwrap();
    assert_eq!(request.base_url, url);
    assert_eq!(request.api_key.as_deref(), Some("sk-new"));

    // 列出：key 只说有没有
    let listed = client.call("providers.list", Value::Null).await.unwrap();
    assert_eq!(listed[0]["id"], id.as_str());
    assert_eq!(listed[0]["displayName"], "测试网关");
    assert_eq!(
        listed[0]["endpoints"],
        json!([{ "api": "openai-responses", "baseUrl": url }])
    );
    // 每个模型都写明走的协议
    assert_eq!(listed[0]["models"][0]["api"], "openai-responses");
    assert_eq!(listed[0]["apiKeyConfigured"], true);
    assert!(listed[0].get("apiKey").is_none());

    // 编辑：不合法的被拒，文件不动；没填 key 时发现模型用存着的那个
    let rejected = client
        .call(
            "providers.save",
            json!({ "id": id, "displayName": "x", "endpoints": [{ "api": "openai-responses", "baseUrl": url }], "apiKey": "", "models": [] }),
        )
        .await
        .unwrap_err();
    assert_eq!(rejected["code"], "providers/rejected");
    client
        .call(
            "providers.discover",
            json!({ "providerId": id, "api": "openai-responses", "baseUrl": url, "apiKey": "" }),
        )
        .await
        .unwrap();
    assert_eq!(seen.lock().unwrap().last().unwrap(), "Bearer sk-new");
    client
        .call(
            "providers.save",
            json!({ "id": id, "displayName": "改名", "endpoints": [{ "api": "openai-completions", "baseUrl": url }], "apiKey": "",
                    "models": [{ "id": "model-b" }] }),
        )
        .await
        .unwrap();
    assert!(routes.resolve(&id, "model-a").is_none());
    let renamed = routes.routes();
    assert_eq!(renamed[0].display_name, "改名");
    // 没填 key：沿用已存的
    assert_eq!(
        routes
            .resolve(&id, "model-b")
            .unwrap()
            .source
            .credentials(&id, ModelApi::OpenaiCompletions)
            .await
            .unwrap()
            .api_key
            .as_deref(),
        Some("sk-new")
    );

    // 发现失败给出技术说明
    let failed = client
        .call("providers.discover", json!({ "api": "openai-completions", "baseUrl": format!("{url}/missing"), "apiKey": "" }))
        .await
        .unwrap_err();
    assert_eq!(failed["code"], "providers/discovery-failed");
    assert!(failed["message"].as_str().unwrap().contains("answered 404"));

    // 删除：路由、key 与配置一起去掉
    client
        .call("providers.delete", json!({ "id": id }))
        .await
        .unwrap();
    assert!(routes.routes().is_empty());
    assert_eq!(
        client.call("providers.list", Value::Null).await.unwrap(),
        json!([])
    );
    let credentials = std::fs::read_to_string(home.path().join(".credentials.yaml")).unwrap();
    assert!(!credentials.contains(&key_ref));
}

/// 一个服务几个地址：每个模型按自己的协议取那个协议的地址。第一个地址照旧写成 `api` 与 `baseURL`（0.12 只认它），其余进
/// `baseURLs`；走第一个地址的模型不写 `api`。
#[tokio::test]
async fn each_model_uses_the_address_of_its_protocol() {
    let home = tempfile::tempdir().unwrap();
    let (_app, remote, routes) = host(home.path()).await;
    let mut client = Client::connect(remote);
    let openai = "https://openrouter.ai/api/v1";
    let anthropic = "https://openrouter.ai/api";
    let draft = |endpoints: Value, claude: &str| {
        json!({ "displayName": "OpenRouter", "endpoints": endpoints, "apiKey": "sk-or",
                "models": [{ "id": "deepseek/deepseek-v4-flash", "api": "openai-completions" },
                           { "id": "anthropic/claude-sonnet-4.6", "api": claude }] })
    };
    let both = json!([{ "api": "openai-completions", "baseUrl": openai },
                      { "api": "anthropic-messages", "baseUrl": anthropic }]);
    let id = client
        .call("providers.save", draft(both.clone(), "anthropic-messages"))
        .await
        .unwrap();
    let id = id.as_str().unwrap().to_owned();
    let patch =
        std::fs::read_to_string(home.path().join("profiles/ftai/cordis.patch.yml")).unwrap();
    assert!(
        patch.contains(&format!(
            "api: openai-completions\n        baseURL: {openai}\n        baseURLs:\n          anthropic-messages: {anthropic}\n"
        )),
        "{patch}"
    );
    assert!(
        patch.contains("- id: deepseek/deepseek-v4-flash\n")
            && patch
                .contains("- id: anthropic/claude-sonnet-4.6\n          api: anthropic-messages\n"),
        "{patch}"
    );
    for (model, api, url) in [
        (
            "deepseek/deepseek-v4-flash",
            ModelApi::OpenaiCompletions,
            openai,
        ),
        (
            "anthropic/claude-sonnet-4.6",
            ModelApi::AnthropicMessages,
            anthropic,
        ),
    ] {
        let resolved = routes.resolve(&id, model).unwrap();
        assert_eq!(resolved.model.api, api, "{model}");
        let request = resolved.source.credentials(&id, api).await.unwrap();
        assert_eq!(
            (request.base_url.as_str(), request.api_key.as_deref()),
            (url, Some("sk-or"))
        );
    }
    // 没有地址的协议取不到凭据
    let error = routes
        .resolve(&id, "deepseek/deepseek-v4-flash")
        .unwrap()
        .source
        .credentials(&id, ModelApi::OpenaiResponses)
        .await
        .unwrap_err();
    assert_eq!(error.code, ftai_llm::ErrorCode::Unsupported);
    let listed = client.call("providers.list", Value::Null).await.unwrap();
    assert_eq!(listed[0]["endpoints"], both);
    assert_eq!(listed[0]["models"][0]["api"], "openai-completions");
    assert_eq!(listed[0]["models"][1]["api"], "anthropic-messages");

    // 同一协议两个地址、模型走没有地址的协议，都不写进文件
    let twice = json!([{ "api": "openai-completions", "baseUrl": openai },
                       { "api": "openai-completions", "baseUrl": anthropic }]);
    let only = json!([{ "api": "openai-completions", "baseUrl": openai }]);
    for (endpoints, claude) in [
        (twice, "openai-completions"),
        (only, "anthropic-messages"),
        (json!([]), "openai-completions"),
    ] {
        let mut draft = draft(endpoints, claude);
        draft["id"] = json!(id);
        let rejected = client.call("providers.save", draft).await.unwrap_err();
        assert_eq!(rejected["code"], "providers/rejected");
    }
    assert_eq!(
        client.call("providers.list", Value::Null).await.unwrap(),
        listed
    );
}

#[tokio::test]
async fn routes_without_a_stored_key_fail_as_missing_credential() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join("profiles/ftai");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("cordis.patch.yml"),
        "# header\n- id: llm-pi-ai\n  name: \"@deepseek-ai/dsh-llm-pi-ai\"\n  config:\n    providers:\n      custom-00000001:\n        displayName: Old\n        api: openai-completions\n        baseURL: http://127.0.0.1:9/v1\n        apiKeyEnv: CUSTOM_00000001_API_KEY\n        models:\n          - id: m\n",
    )
    .unwrap();
    let (_app, _remote, routes) = host(home.path()).await;
    // 启动时读到已有的路由
    let resolved = routes.resolve("custom-00000001", "m").unwrap();
    assert_eq!(resolved.model.max_output_tokens, 32_768);
    let error = resolved
        .source
        .credentials("custom-00000001", ModelApi::OpenaiCompletions)
        .await
        .unwrap_err();
    assert_eq!(error.code, ftai_llm::ErrorCode::MissingCredential);
}

/// 新建时没填 key：路由不用 key（本地服务），请求不带 Authorization；编辑时没填 key 仍不用，填了才换成有 key 的路由。
#[tokio::test]
async fn routes_saved_without_a_key_send_no_key() {
    let home = tempfile::tempdir().unwrap();
    let (url, seen) = start_provider().await;
    let (_app, remote, routes) = host(home.path()).await;
    let mut client = Client::connect(remote);
    let save = |id: Option<&str>, key: &str| {
        let mut draft = json!({ "displayName": "Ollama", "endpoints": [{ "api": "openai-completions", "baseUrl": url }],
                                "apiKey": key, "models": [{ "id": "model-a" }] });
        if let Some(id) = id {
            draft["id"] = json!(id);
        }
        draft
    };
    let patch =
        || std::fs::read_to_string(home.path().join("profiles/ftai/cordis.patch.yml")).unwrap();

    let id = client.call("providers.save", save(None, "")).await.unwrap();
    let id = id.as_str().unwrap().to_owned();
    assert!(!patch().contains("apiKeyEnv"), "{}", patch());
    let request = routes
        .resolve(&id, "model-a")
        .unwrap()
        .source
        .credentials(&id, ModelApi::OpenaiCompletions)
        .await
        .unwrap();
    assert_eq!(
        (request.base_url.as_str(), request.api_key),
        (url.as_str(), None)
    );
    let listed = client.call("providers.list", Value::Null).await.unwrap();
    assert_eq!(
        (&listed[0]["keyless"], &listed[0]["apiKeyConfigured"]),
        (&json!(true), &json!(false))
    );
    // 发现模型（编辑已有路由、没填 key）不带 Authorization
    client
        .call(
            "providers.discover",
            json!({ "providerId": id, "api": "openai-completions", "baseUrl": url, "apiKey": "" }),
        )
        .await
        .unwrap();
    assert_eq!(seen.lock().unwrap().last().unwrap(), "");

    // 编辑没填 key：仍不用 key
    client
        .call("providers.save", save(Some(&id), ""))
        .await
        .unwrap();
    assert!(!patch().contains("apiKeyEnv"), "{}", patch());

    // 编辑填了 key：换成有 key 的路由
    client
        .call("providers.save", save(Some(&id), "sk-local"))
        .await
        .unwrap();
    let listed = client.call("providers.list", Value::Null).await.unwrap();
    assert_eq!(
        (&listed[0]["keyless"], &listed[0]["apiKeyConfigured"]),
        (&json!(false), &json!(true))
    );
    let request = routes
        .resolve(&id, "model-a")
        .unwrap()
        .source
        .credentials(&id, ModelApi::OpenaiCompletions)
        .await
        .unwrap();
    assert_eq!(request.api_key.as_deref(), Some("sk-local"));
}

#[tokio::test]
async fn importer_creates_routes_with_given_ids() {
    use ftai_plugin_providers::profile::{Profile, ProviderModel, key_ref_for};
    use ftai_plugin_providers::{CreateError, PROVIDERS};

    let home = tempfile::tempdir().unwrap();
    let (app, _remote, routes) = host(home.path()).await;
    let providers = app.context().get(PROVIDERS).unwrap();
    let id = "custom-0a1b2c3d";
    let profile = |models: Vec<ProviderModel>| Profile {
        display_name: Some("旧网关".into()),
        api: Some("openai-completions".into()),
        base_url: Some("http://127.0.0.1:9/v1".into()),
        base_urls: Default::default(),
        api_key_env: Some(key_ref_for(id)),
        models,
        headers: Default::default(),
        unsupported: Default::default(),
    };
    let model = ProviderModel {
        id: "m".into(),
        name: None,
        context_window: None,
        max_tokens: Some(4096),
        images: None,
        reasoning: None,
        api: None,
    };
    let credentials =
        || std::fs::read_to_string(home.path().join(".credentials.yaml")).unwrap_or_default();

    // 被拒：不合法的路由什么都不存
    let error = providers
        .create(id, &profile(Vec::new()), Some("sk-old"))
        .await
        .unwrap_err();
    assert!(matches!(error, CreateError::Rejected(_)), "{error}");
    assert!(!credentials().contains("sk-old"));
    assert!(providers.routes().unwrap().is_empty());

    // 建好：key 存在 apiKeyEnv 下，路由当场注册，列得出来
    providers
        .create(id, &profile(vec![model.clone()]), Some("sk-old"))
        .await
        .unwrap();
    assert!(credentials().contains("CUSTOM_0A1B2C3D_API_KEY") && credentials().contains("sk-old"));
    let resolved = routes.resolve(id, "m").unwrap();
    assert_eq!(resolved.model.max_output_tokens, 4096);
    assert_eq!(
        resolved
            .source
            .credentials(id, ModelApi::OpenaiCompletions)
            .await
            .unwrap()
            .api_key
            .as_deref(),
        Some("sk-old")
    );
    let listed = providers.routes().unwrap();
    assert_eq!(listed, vec![(id.to_owned(), profile(vec![model.clone()]))]);

    // 同一个 id 再建：拒绝，原来的 key 不动
    let error = providers
        .create(id, &profile(vec![model]), Some("sk-other"))
        .await
        .unwrap_err();
    assert!(matches!(error, CreateError::Exists), "{error}");
    assert!(credentials().contains("sk-old") && !credentials().contains("sk-other"));

    // 写配置失败：刚存的 key 删掉
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir = home.path().join("profiles/ftai");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let other = "custom-ffffffff";
        let mut second = profile(vec![ProviderModel {
            id: "n".into(),
            name: None,
            context_window: None,
            max_tokens: None,
            images: None,
            reasoning: None,
            api: None,
        }]);
        second.api_key_env = Some(key_ref_for(other));
        let error = providers
            .create(other, &second, Some("sk-second"))
            .await
            .unwrap_err();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(matches!(error, CreateError::Failed(_)), "{error}");
        assert!(!credentials().contains("sk-second") && credentials().contains("sk-old"));
        assert!(routes.resolve(other, "n").is_none());
    }
}

async fn wait_for(what: &str, limit: Duration, mut done: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + limit;
    while !done() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {what}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// 设置之外改了 profile 补丁（并存期 0.12 写的、手工编辑）：不用重启，当场重新注册（同 0.12 监听文件）。
#[tokio::test]
async fn external_profile_edits_take_effect_without_a_restart() {
    use ftai_plugin_providers::profile::{ROW_ID, ROW_NAME};
    let home = tempfile::tempdir().unwrap();
    let (_app, _remote, routes) = host(home.path()).await;
    let patch = ftai_profile::ProfilePatch::new(home.path());
    let provider = |name: &str| json!({ "displayName": name, "api": "openai-completions", "baseURL": "http://127.0.0.1:9/v1", "models": [{ "id": "m" }] });

    // 原子替换整个文件（0.12 与我们的写法）。监听在后台建，插件启动时还不一定在（见 `watch_profile`）：这次改动可能
    // 早于监听，由监听就位后的那次重读补上。建监听要多久由 fseventsd 决定（本机 `target` 里实测要八九秒），这里给足；
    // 等到之后监听已经在了，后面的步骤照常等
    patch
        .edit(ROW_ID, ROW_NAME, |_| {
            Ok(Some(
                json!({ "providers": { "custom-0000000a": provider("A") } }),
            ))
        })
        .await
        .unwrap();
    wait_for("the added route", Duration::from_secs(60), || {
        routes.resolve("custom-0000000a", "m").is_some()
    })
    .await;

    // 同一个文件里别的行变了，路由不重新注册：注册的那份还在
    let before = routes.resolve("custom-0000000a", "m").unwrap();
    patch
        .edit("ftai-default-model", "@ftai/x", |_| {
            Ok(Some(json!({ "model": "m" })))
        })
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    let after = routes.resolve("custom-0000000a", "m").unwrap();
    assert!(Arc::ptr_eq(&before.source, &after.source));

    // 就地改写（编辑器的写法）：换掉一条、删掉一条
    let text = std::fs::read_to_string(patch.path()).unwrap();
    std::fs::write(
        patch.path(),
        text.replace("custom-0000000a", "custom-0000000b"),
    )
    .unwrap();
    wait_for("the renamed route", Duration::from_secs(5), || {
        routes.resolve("custom-0000000b", "m").is_some()
            && routes.resolve("custom-0000000a", "m").is_none()
    })
    .await;

    // 改坏了读不出来：已注册的留着；改好后照常生效
    std::fs::write(patch.path(), "- id: [unterminated\n").unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(routes.resolve("custom-0000000b", "m").is_some());
    std::fs::write(patch.path(), "[]\n").unwrap();
    wait_for("the removed route", Duration::from_secs(5), || {
        routes.resolve("custom-0000000b", "m").is_none()
    })
    .await;
}

/// 建不起监听也照常启动：监听不在 apply 里（见 `watch_profile`），建监听卡住或失败都不拖住插件与依赖它的插件。数据目录
/// 只读时建不出补丁所在的目录，监听确定地建不起来；读补丁照常（文件不在即没有路由），设置页的方法都在。
#[cfg(unix)]
#[tokio::test]
async fn starts_without_waiting_for_the_profile_watch() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    let profiles = home.path().join("profiles");
    std::fs::create_dir(&profiles).unwrap();
    std::fs::set_permissions(&profiles, std::fs::Permissions::from_mode(0o500)).unwrap();
    let (_app, remote, _routes) = host(home.path()).await;
    let mut client = Client::connect(remote);
    assert_eq!(
        client.call("providers.list", Value::Null).await,
        Ok(json!([]))
    );
    std::fs::set_permissions(&profiles, std::fs::Permissions::from_mode(0o700)).unwrap();
}
