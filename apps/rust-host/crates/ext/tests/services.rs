//! 宿主服务的分派：按名字找到提供方、按位置解参数、声明式注册挂在调用方给的作用域上、提供方缺席与参数错误的错误码。

use std::sync::{Arc, Mutex};

use ftai_ext::{
    ApiError, Caller, Dispatched, Invocation, PromptAssembly, PromptContextSpec, PromptSectionSpec,
    Registration, SESSIONS_API, SYSTEM_PROMPT_API, SessionsApi, SystemPromptApi, dispatch,
};
use ftai_framework::{App, Context};
use futures::future::BoxFuture;
use futures::{FutureExt, StreamExt};
use serde_json::{Value, json};

#[derive(Default)]
struct Sessions {
    records: Mutex<Vec<(Option<String>, String, String, Value)>>,
}

impl SessionsApi for Sessions {
    fn append_plugin_record(
        &self,
        caller: &Caller,
        session_id: String,
        record_type: String,
        data: Value,
    ) -> BoxFuture<'static, anyhow::Result<u64>> {
        let mut records = self.records.lock().unwrap();
        records.push((caller.plugin.clone(), session_id, record_type, data));
        let seq = records.len() as u64;
        async move { Ok(seq) }.boxed()
    }

    fn events(
        &self,
        _caller: &Caller,
        session_id: String,
        _from_seq: Option<u64>,
        _to_seq: Option<u64>,
    ) -> BoxFuture<'static, anyhow::Result<Vec<Value>>> {
        async move {
            if session_id == "missing" {
                return Err(ApiError::new("unknown_session", "no such session").into());
            }
            Ok(vec![json!({ "type": "turn/start", "seq": 0 })])
        }
        .boxed()
    }

    fn header(
        &self,
        _caller: &Caller,
        _session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<Value>>> {
        async { Ok(None) }.boxed()
    }

    fn surface(
        &self,
        _caller: &Caller,
        _session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Vec<Value>>> {
        async { Ok(Vec::new()) }.boxed()
    }

    fn seq(
        &self,
        _caller: &Caller,
        _session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<u64>> {
        async { Ok(0) }.boxed()
    }

    fn prepare(
        &self,
        _caller: &Caller,
        _session_id: Option<String>,
        _cwd: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<ftai_ext::PreparedSession>> {
        unimplemented!()
    }

    fn enter(
        &self,
        _caller: &Caller,
        _session: ftai_ext::PreparedSession,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        unimplemented!()
    }

    fn announce(
        &self,
        _caller: &Caller,
        _session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        unimplemented!()
    }

    fn release(
        &self,
        _caller: &Caller,
        _session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        unimplemented!()
    }

    fn fork(
        &self,
        _caller: &Caller,
        _source: String,
        _boundary: Option<u64>,
        _child_session_id: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<ftai_ext::AgentRef>> {
        unimplemented!()
    }

    fn flush(
        &self,
        _caller: &Caller,
        _session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<bool>> {
        unimplemented!()
    }

    fn lifecycle(
        &self,
        _caller: &Caller,
        _session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<ftai_ext::SessionLifecycle>> {
        unimplemented!()
    }

    fn append(
        &self,
        _caller: &Caller,
        _session_id: String,
        _event_type: String,
        _data: Value,
    ) -> BoxFuture<'static, anyhow::Result<Value>> {
        unimplemented!()
    }

    fn request_header(
        &self,
        _caller: &Caller,
        _session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<Value>>> {
        unimplemented!()
    }

    fn request_context(
        &self,
        _caller: &Caller,
        _session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<Value>>> {
        unimplemented!()
    }

    fn derive_messages(
        &self,
        _caller: &Caller,
        _session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Vec<Value>>> {
        unimplemented!()
    }

    fn derive_event_message(
        &self,
        _caller: &Caller,
        _session_id: String,
        _event: Value,
    ) -> BoxFuture<'static, anyhow::Result<Option<Value>>> {
        unimplemented!()
    }

    fn register_message_projection(
        &self,
        _registration: &Registration,
        _event_type: String,
    ) -> anyhow::Result<()> {
        unimplemented!()
    }
}

/// 记下注册，撤销作用域时移除。
#[derive(Default)]
struct Prompt {
    sections: Arc<Mutex<Vec<String>>>,
}

impl SystemPromptApi for Prompt {
    fn section(
        &self,
        registration: &Registration,
        agent: Option<String>,
        section: PromptSectionSpec,
    ) -> anyhow::Result<()> {
        anyhow::ensure!(agent.is_none(), "agent sections are not supported here");
        let sections = self.sections.clone();
        sections.lock().unwrap().push(section.name.clone());
        registration.scope.effect(move || {
            sections
                .lock()
                .unwrap()
                .retain(|name| *name != section.name);
        });
        Ok(())
    }

    fn context(
        &self,
        _registration: &Registration,
        _agent: Option<String>,
        _context: PromptContextSpec,
    ) -> anyhow::Result<()> {
        unreachable!("not used here")
    }

    fn suppress_runtime_context(
        &self,
        _registration: &Registration,
        _agent: Option<String>,
    ) -> anyhow::Result<()> {
        unreachable!("not used here")
    }

    fn tools(&self, _registration: &Registration, _agent: Option<String>) -> anyhow::Result<()> {
        unreachable!("not used here")
    }

    fn variable(
        &self,
        _registration: &Registration,
        _agent: Option<String>,
        _name: String,
    ) -> anyhow::Result<()> {
        unreachable!("not used here")
    }

    fn assemble(
        &self,
        _caller: &Caller,
        _agent: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<PromptAssembly>> {
        unreachable!("not used here")
    }

    fn refresh_context(
        &self,
        _caller: &Caller,
        _assembly: PromptAssembly,
        _agent: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<PromptAssembly>> {
        unreachable!("not used here")
    }
}

fn caller() -> Caller {
    Caller {
        plugin: Some("demo".to_owned()),
        first_party: false,
        app: None,
        capabilities: ftai_ext::Capabilities::ALL,
    }
}

fn no_registration() -> Registration {
    panic!("call methods do not register")
}

async fn settle(dispatched: Dispatched) -> Result<Value, ApiError> {
    match dispatched {
        Dispatched::Now(result) => result,
        Dispatched::Later(future) => future.await,
        Dispatched::Stream(_) => panic!("no stream methods here"),
    }
}

#[tokio::test]
async fn calls_reach_the_provider_with_positional_arguments() {
    let app = App::new();
    let sessions = Arc::new(Sessions::default());
    app.context()
        .provide(SESSIONS_API, sessions.clone() as Arc<dyn SessionsApi>)
        .unwrap();
    let invocation = || Invocation {
        caller: caller(),
        register: &no_registration,
    };

    let seq = settle(dispatch(
        app.context(),
        "sessions",
        "appendPluginRecord",
        json!(["s1", "plugin:demo/note", { "n": 1 }]),
        invocation(),
    ))
    .await;
    assert_eq!(seq, Ok(json!(1)));
    assert_eq!(
        sessions.records.lock().unwrap()[0],
        (
            Some("demo".to_owned()),
            "s1".to_owned(),
            "plugin:demo/note".to_owned(),
            json!({ "n": 1 })
        )
    );

    let events = settle(dispatch(
        app.context(),
        "sessions",
        "events",
        json!(["s1", null, null]),
        invocation(),
    ))
    .await;
    assert_eq!(events, Ok(json!([{ "type": "turn/start", "seq": 0 }])));

    // 提供方给的错误码原样带出
    let missing = settle(dispatch(
        app.context(),
        "sessions",
        "events",
        json!(["missing", null, null]),
        invocation(),
    ))
    .await;
    assert_eq!(missing.unwrap_err().code, "unknown_session");

    let invalid = settle(dispatch(
        app.context(),
        "sessions",
        "events",
        json!([42]),
        invocation(),
    ))
    .await;
    assert_eq!(invalid.unwrap_err().code, "invalid_params");

    let unknown = settle(dispatch(
        app.context(),
        "sessions",
        "nothing",
        json!([]),
        invocation(),
    ))
    .await;
    assert_eq!(unknown.unwrap_err().code, "unknown_method");
}

#[tokio::test]
async fn registrations_live_on_the_given_scope() {
    let app = App::new();
    let prompt = Arc::new(Prompt::default());
    let registration_scope = app.context().child("registration");
    let make = {
        let scope = registration_scope.clone();
        move || Registration {
            scope: scope.clone(),
            caller: caller(),
            callback: Arc::new(|_| async { Ok(Value::Null) }.boxed()),
            stream: Arc::new(|_| futures::stream::empty().boxed()),
            pull: Arc::new(|_| futures::stream::empty().boxed()),
        }
    };

    // 提供方不在：不建注册
    let absent = dispatch(
        app.context(),
        "systemPrompt",
        "section",
        json!([null, { "name": "a", "order": 1, "text": "A" }]),
        Invocation {
            caller: caller(),
            register: &no_registration,
        },
    );
    assert_eq!(settle(absent).await.unwrap_err().code, "unavailable");

    let provider: Context = app.context().child("provider");
    provider
        .provide(
            SYSTEM_PROMPT_API,
            prompt.clone() as Arc<dyn SystemPromptApi>,
        )
        .unwrap();
    let registered = dispatch(
        app.context(),
        "systemPrompt",
        "section",
        json!([null, { "name": "a", "order": 1, "text": "A" }]),
        Invocation {
            caller: caller(),
            register: &make,
        },
    );
    // 声明式注册就地生效
    assert!(matches!(&registered, Dispatched::Now(Ok(Value::Null))));
    assert_eq!(*prompt.sections.lock().unwrap(), vec!["a".to_owned()]);

    let rejected = dispatch(
        app.context(),
        "systemPrompt",
        "section",
        json!(["agent-1", { "name": "b", "order": 1, "text": "B" }]),
        Invocation {
            caller: caller(),
            register: &make,
        },
    );
    assert_eq!(settle(rejected).await.unwrap_err().code, "failed");

    registration_scope.dispose();
    assert!(prompt.sections.lock().unwrap().is_empty());

    // 提供方撤销后不再可用
    provider.dispose();
    let gone = dispatch(
        app.context(),
        "systemPrompt",
        "section",
        json!([null, { "name": "c", "order": 1, "text": "C" }]),
        Invocation {
            caller: caller(),
            register: &no_registration,
        },
    );
    assert_eq!(settle(gone).await.unwrap_err().code, "unavailable");
}
