//! 文件服务、先读后改与文件工具（crate::fs）：直接经工具注册表执行 read、write、edit，核对给模型的文本、tool/result 的
//! 错误码与 `meta`，以及 `fs/write-intent` 的监听者在写入之前看得到原文件（本轮改动记录的用法）。写入按会话的权限围住，
//! 所以宿主上挂着引擎，每个会话按默认的「可写工作区」以调用目录为工作区建立；围栏与提权见 tests/turn.rs。

use std::path::Path;
use std::sync::{Arc, Mutex};

use ftai_agent::engine::Engine;
use ftai_agent::fs::FS;
use ftai_agent::registry::{TOOLS, ToolRegistry, ToolResult};
use ftai_agent::remote::ENGINE;
use ftai_ext::{AgentRef, FsWriteIntentPoint, ToolExecution};
use ftai_framework::{App, Context, PluginSpec, PluginStatus};
use serde_json::{Value, json};

struct Host {
    _app: App,
    registry: Arc<ToolRegistry>,
    engine: Arc<Engine>,
    _home: tempfile::TempDir,
}

async fn host(extra: Option<PluginSpec>) -> Host {
    let app = App::new();
    let registry = Arc::new(ToolRegistry::default());
    app.context().provide(TOOLS, registry.clone()).unwrap();
    let home = tempfile::tempdir().unwrap();
    let engine = Arc::new(Engine::new(
        app.context().clone(),
        home.path(),
        &home.path().join("agents"),
        home.path().to_path_buf(),
        reqwest::Client::new(),
        Arc::default(),
    ));
    app.context().provide(ENGINE, engine.clone()).unwrap();
    app.register(ftai_agent::fs::plugin()).unwrap();
    app.register(ftai_agent::fs::observation::plugin()).unwrap();
    app.register(ftai_agent::fs::tools::plugin()).unwrap();
    let mut names = vec!["fs", "fs-observation-policy", "tool-fs"];
    if let Some(extra) = extra {
        names.push(extra.name());
        app.register(extra).unwrap();
    }
    app.compose(
        &names
            .iter()
            .map(|name| (*name, Value::Null))
            .collect::<Vec<_>>(),
    )
    .unwrap();
    for name in names {
        assert_eq!(app.settled(name).await.unwrap(), PluginStatus::Active);
    }
    Host {
        _app: app,
        registry,
        engine,
        _home: home,
    }
}

impl Host {
    async fn call(&self, session: &str, cwd: &Path, name: &str, arguments: Value) -> ToolResult {
        self.engine
            .create(session, Some(&cwd.to_string_lossy()))
            .await
            .unwrap();
        let tool = self
            .registry
            .view(session)
            .into_iter()
            .find(|tool| tool.schema.name == name)
            .unwrap();
        let exec = ToolExecution {
            root_call_id: None,
            token: format!("{session}-{name}"),
            call_id: format!("call-{name}"),
            name: name.to_owned(),
            arguments: arguments.to_string(),
            agent: AgentRef {
                id: session.to_owned(),
                cwd: Some(cwd.to_string_lossy().into_owned()),
            },
            model: None,
        };
        tool.executor.execute(exec, cwd.to_path_buf()).await
    }
}

fn real(path: &Path) -> String {
    dunce::canonicalize(path)
        .unwrap()
        .to_string_lossy()
        .into_owned()
}

#[tokio::test]
async fn write_intent_listeners_see_the_file_before_it_changes() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path();
    std::fs::write(cwd.join("notes.md"), "before").unwrap();
    // 同本轮改动记录：prepend、先交给后面的决定者，再存下原文件
    let captured: Arc<Mutex<Vec<(String, String, Option<String>)>>> = Arc::default();
    let seen = captured.clone();
    let recorder = PluginSpec::new("recorder", move |ctx: Context, (): ()| {
        let seen = seen.clone();
        async move {
            let fs = ctx.get(FS).unwrap();
            ctx.on_waterfall_prepend::<FsWriteIntentPoint, _, _>(move |intent, next| {
                let (seen, fs) = (seen.clone(), fs.clone());
                async move {
                    let decision = next.run(intent.clone()).await;
                    let path = fs.process_path(&intent.target);
                    let before = std::fs::read_to_string(&path).unwrap_or_default();
                    let call = intent.execution.as_ref().map(|exec| exec.call_id.clone());
                    seen.lock()
                        .unwrap()
                        .push((path.to_string_lossy().into_owned(), before, call));
                    decision
                }
            });
            Ok(())
        }
    })
    .inject(&[FS.name()]);
    let host = host(Some(recorder)).await;
    host.call("s1", cwd, "read", json!({ "file_path": "notes.md" }))
        .await;
    let written = host
        .call(
            "s1",
            cwd,
            "write",
            json!({ "file_path": "notes.md", "content": "after" }),
        )
        .await;
    assert!(!written.is_error, "{}", written.text());
    assert_eq!(
        *captured.lock().unwrap(),
        [(
            real(&cwd.join("notes.md")),
            "before".to_owned(),
            Some("call-write".to_owned())
        )]
    );
    // 决定仍是观察策略的：读过的按版本替换，写入成功
    assert_eq!(
        std::fs::read_to_string(cwd.join("notes.md")).unwrap(),
        "after"
    );
}
