//! 启动时读已有的 profile 补丁注册路由；导入器用的进程内服务按给定 id 建路由；建不起配置监听也照常启动。

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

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

#[tokio::test]
async fn importer_creates_routes_with_given_ids() {
    use ftai_plugin_providers::profile::{Profile, ProviderModel, key_ref_for};
    use ftai_plugin_providers::{CreateError, PROVIDERS};

    let home = tempfile::tempdir().unwrap();
    let (app, _remote, routes) = host(home.path()).await;
    let providers = app.context().get(PROVIDERS).unwrap();
    let id = "custom-0a1b2c3d";
    let profile = |models: Vec<ProviderModel>| Profile {
        preset: None,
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
        verbosity: None,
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
            verbosity: None,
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
