use super::*;
use ftai_ext::{ModelRoute, ProviderErrorDetails};
use ftai_framework::App;
use ftai_llm::routes::ModelRoutes;
use ftai_plugin_credentials_keyring::file::FileProvider;
use serde_json::json;

fn grant(client: &str, token: &str) -> Grant {
    Grant {
        client_id: client.into(),
        sub: "same-subject".into(),
        email: Some("user@example.invalid".into()),
        tokens: Tokens {
            access_token: token.into(),
            id_token: "sample-identity-token".into(),
            refresh_token: None,
            expires_at: i64::MAX,
            scope: "openid chatgpt.tokens.use.direct".into(),
        },
    }
}

fn spec() -> Vec<ModelSpec> {
    vec![
        serde_json::from_value(json!({
            "id":"same-model", "name":"Model", "api": ModelApi::OpenaiResponses,
            "contextWindow": 32000, "maxOutputTokens":4096, "reasoningEfforts":[]
        }))
        .unwrap(),
    ]
}

struct Fixture {
    home: tempfile::TempDir,
    app: App,
    routes: Arc<ModelRoutes>,
}

impl Fixture {
    fn new() -> Self {
        Self {
            home: tempfile::tempdir().unwrap(),
            app: App::new(),
            routes: Arc::default(),
        }
    }

    fn storage(&self) -> Arc<FileProvider> {
        Arc::new(FileProvider::plugin_space(
            self.app.context().clone(),
            self.home.path(),
        ))
    }

    fn vault(&self) -> Vault {
        Vault::new(self.home.path().into(), self.storage())
    }

    fn session(&self) -> (Session, mpsc::UnboundedReceiver<Message>) {
        let (send, inbox) = mpsc::unbounded_channel();
        let config =
            serde_json::from_value(json!({"configPath": self.home.path().join("proxy.json")}))
                .unwrap();
        let network =
            Arc::new(FtaiNetwork::new(config, self.storage(), Arc::new(|_| None)).unwrap());
        let source = Arc::new(Source {
            generation: 0,
            send,
            network,
        });
        let ctx = self.app.context();
        let route = self
            .routes
            .register_subscription(
                ctx,
                ModelRoute {
                    provider: PROVIDER.into(),
                    display_name: "ChatGPT".into(),
                    models: vec![],
                },
                source.clone(),
            )
            .unwrap();
        (
            Session::new(
                ctx.clone(),
                self.vault(),
                route,
                source,
                watch::Sender::new(Status::default()),
            ),
            inbox,
        )
    }
}

#[test]
fn reauthorization_is_bound_to_both_subject_and_issued_client_not_email() {
    let mut book = Registrations::default();
    let first = book.accept(None, grant("one", "first")).unwrap();
    let second = book.accept(None, grant("two", "second")).unwrap();
    assert_ne!(first, second);
    assert_ne!(
        book.find(&first).unwrap().view().label,
        book.find(&second).unwrap().view().label
    );
    let mut swapped = grant("one", "replacement");
    swapped.sub = "another-subject".into();
    assert_eq!(book.accept(Some(&first), swapped), Err(Issue::Identity));
    assert_eq!(
        book.accept(Some(&first), grant("two", "other")),
        Err(Issue::Identity)
    );
    assert_eq!(
        book.accept(None, grant("one", "other")),
        Err(Issue::Identity)
    );
    assert_eq!(
        book.find(&first)
            .unwrap()
            .tokens
            .as_ref()
            .unwrap()
            .access_token,
        "first"
    );
    assert_eq!(
        book.accept(Some(&first), grant("one", "new")).unwrap(),
        first
    );
    assert_eq!(
        book.find(&second)
            .unwrap()
            .tokens
            .as_ref()
            .unwrap()
            .access_token,
        "second"
    );
}

#[tokio::test]
async fn restart_and_disclosure_boundaries() {
    let f = Fixture::new();
    let (mut session, _) = f.session();
    let mut identity = grant("issued-client", "synthetic-access-value");
    identity.tokens.scope = "openid profile".into();
    identity.tokens.refresh_token = Some("synthetic-refresh-value".into());
    assert_eq!(session.accept(None, identity).await, Err(Issue::Permission));
    let book = f.vault().load().await.unwrap();
    assert_eq!(book.host_id, session.book.host_id);
    let id = book.current.as_deref().unwrap();
    assert_eq!(book.find(id).unwrap().state(), AccountState::IdentityOnly);
    assert_eq!(session.access().await, Err(Issue::Permission));
    assert!(f.routes.subscription(PROVIDER, "same-model").is_none());
    let snapshot = serde_json::to_string(&*session.status.borrow()).unwrap();
    let path = f.home.path().join("chatgpt/registrations.v1");
    let mut data = std::fs::read(&path).unwrap();
    for secret in [
        "issued-client",
        "same-subject",
        "sample-identity-token",
        "synthetic-refresh-value",
        "synthetic-access-value",
        book.host_id.as_str(),
    ] {
        assert!(!snapshot.contains(secret));
        assert!(!data.windows(secret.len()).any(|w| w == secret.as_bytes()));
    }
    data[12] ^= 1;
    std::fs::write(path, data).unwrap();
    assert!(matches!(f.vault().load().await, Err(Issue::Storage)));
}

#[tokio::test]
async fn rotated_tokens_survive_restart_and_only_confirmed_revocation_clears_them() {
    let f = Fixture::new();
    let (mut s, _) = f.session();
    let id = s.book.accept(None, grant("app", "first")).unwrap();
    s.activate(id.clone(), spec()).await.unwrap();
    let mut tokens = grant("app", "rotated").tokens;
    tokens.refresh_token = Some("next-refresh".into());
    assert_eq!(s.rotated(&id, Ok(tokens)).await.unwrap(), "rotated");
    assert_eq!(
        s.rotated(&id, Err(oauth::Error::Network)).await,
        Err(Issue::Network)
    );
    let book = f.vault().load().await.unwrap();
    let tokens = book.find(&id).unwrap().tokens.as_ref().unwrap();
    assert_eq!(tokens.refresh_token.as_deref(), Some("next-refresh"));
    assert_eq!(s.access().await.unwrap(), "rotated");
    assert_eq!(
        s.rotated(&id, Err(oauth::Error::InvalidRefresh)).await,
        Err(Issue::Expired)
    );
    let book = f.vault().load().await.unwrap();
    assert!(book.find(&id).unwrap().tokens.is_none());
    assert_eq!(book.find(&id).unwrap().client_id, "app");
    assert!(f.routes.subscription(PROVIDER, "same-model").is_none());
}

#[tokio::test]
async fn pinned_tasks_cannot_follow_a_switch_and_old_failures_cannot_pause_the_new_account() {
    let f = Fixture::new();
    let (mut s, mut inbox) = f.session();
    s.restore().await.unwrap();
    let a = s.book.accept(None, grant("one", "first")).unwrap();
    let b = s.book.accept(None, grant("two", "second")).unwrap();
    s.activate(a.clone(), spec()).await.unwrap();
    let old = f.routes.subscription(PROVIDER, "same-model").unwrap();
    assert_eq!(
        s.act(Action::Switch("missing".into())).await,
        Err(Issue::Identity)
    );
    assert_eq!(s.access().await.unwrap(), "first");
    s.activate(b.clone(), spec()).await.unwrap();
    let active = f.routes.subscription(PROVIDER, "same-model").unwrap();
    let mut quota = LlmError::new(ErrorCode::Quota, "");
    quota.provider = Some(Box::new(ProviderErrorDetails {
        code: Some("subscription_sharing_usage_limit_exceeded".into()),
        param: None,
        request_id: None,
    }));
    let dispatch = s.dispatch(&mut inbox);
    let check = async {
        old.source.on_failure(&quota);
        assert!(
            old.source
                .credentials(PROVIDER, ModelApi::OpenaiResponses)
                .await
                .is_err()
        );
        let get = || {
            active
                .source
                .credentials(PROVIDER, ModelApi::OpenaiResponses)
        };
        let (first, second) = tokio::join!(get(), get());
        for result in [first, second] {
            let cred = result.unwrap();
            assert_eq!(cred.api_key.as_deref(), Some("second"));
            assert_eq!(cred.base_url, models::API);
        }
        active.source.on_failure(&quota);
        assert!(get().await.is_err());
        assert!(f.routes.subscription(PROVIDER, "same-model").is_none());
        let stored = f.vault().load().await.unwrap();
        assert_eq!(stored.find(&b).unwrap().state(), AccountState::Limited);
        assert_eq!(stored.find(&a).unwrap().state(), AccountState::Authorized);
    };
    tokio::select! { _ = dispatch => unreachable!(), () = check => {} }
    s.act(Action::SignOut(b.clone())).await.unwrap();
    let restarted = f.vault().load().await.unwrap();
    assert!(restarted.current.is_none());
    assert!(restarted.find(&b).unwrap().tokens.is_none());
    assert_eq!(
        restarted.find(&a).unwrap().state(),
        AccountState::Authorized
    );
    assert!(s.access().await.is_err());
}
