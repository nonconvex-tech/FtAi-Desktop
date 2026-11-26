//! 文件服务、先读后改与文件工具（crate::fs）：直接经工具注册表执行 read、write、edit，核对给模型的文本、tool/result 的
//! 错误码与 `meta`，以及 `fs/write-intent` 的监听者在写入之前看得到原文件（本轮改动记录的用法）。写入按会话的权限围住，
//! 所以宿主上挂着引擎，每个会话按默认的「可写工作区」以调用目录为工作区建立；围栏与提权见 tests/turn.rs。

use std::path::Path;
use std::sync::{Arc, Mutex};

use ftai_agent::engine::Engine;
use ftai_agent::fs::FS;
use ftai_agent::registry::{TOOLS, ToolRegistry, ToolResult};
use ftai_agent::remote::ENGINE;
use ftai_ext::{AgentRef, FsWriteIntentPoint, ToolErrorInfo, ToolExecution};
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

fn fs_error(code: &str) -> Option<ToolErrorInfo> {
    Some(ToolErrorInfo::new("FsError", code))
}

fn real(path: &Path) -> String {
    dunce::canonicalize(path)
        .unwrap()
        .to_string_lossy()
        .into_owned()
}

#[tokio::test]
async fn changes_need_a_fresh_read_in_the_same_session() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path();
    std::fs::write(cwd.join("a.rs"), "fn a() {}\nfn b() {}\n").unwrap();
    let host = host(None).await;
    let shown = cwd.join("a.rs").to_string_lossy().into_owned();
    let path = real(&cwd.join("a.rs"));

    // 没读过：编辑与覆盖都被拒绝，并告诉模型先读
    let edit = json!({ "file_path": "a.rs", "old_string": "fn b", "new_string": "fn c" });
    let refused = host.call("s1", cwd, "edit", edit.clone()).await;
    assert_eq!(
        refused.text(),
        format!(
            "Error: cannot modify \"{shown}\": file has not been read — read the file, then retry"
        )
    );
    assert_eq!(refused.error, fs_error("FS_NOT_OBSERVED"));

    // 读：带行号的窗口，`meta` 带结构化的行与语言
    let read = host
        .call("s1", cwd, "read", json!({ "file_path": "a.rs" }))
        .await;
    assert_eq!(
        read.text(),
        format!(
            "<path>{path}</path>\n<type>file</type>\n<content>\n1: fn a() {{}}\n2: fn b() {{}}\n\n(End of file - total 2 lines)\n</content>"
        )
    );
    assert_eq!(
        read.meta,
        Some(json!({
            "path": path,
            "offset": 1,
            "lines": [{ "number": 1, "text": "fn a() {}" }, { "number": 2, "text": "fn b() {}" }],
            "totalLines": 2,
            "lang": "rs",
        }))
    );

    // 另一个会话没读过，照样拒绝
    let other = host.call("s2", cwd, "edit", edit.clone()).await;
    assert_eq!(other.error, fs_error("FS_NOT_OBSERVED"));

    // 读过之后被别人改了：按过期拒绝，告诉模型重读
    std::fs::write(cwd.join("a.rs"), "fn a() {}\nfn b() {}\n// touched\n").unwrap();
    let stale = host.call("s1", cwd, "edit", edit.clone()).await;
    assert_eq!(
        stale.text(),
        format!(
            "Error: cannot edit \"{shown}\": file changed since it was read — re-read the file, then retry"
        )
    );
    assert_eq!(stale.error, fs_error("FS_STALE_VERSION"));

    // 重读后编辑成功；刚改过的文件接着改、整份覆盖都不用再读
    host.call("s1", cwd, "read", json!({ "file_path": "a.rs" }))
        .await;
    let edited = host.call("s1", cwd, "edit", edit).await;
    assert_eq!(
        edited.text(),
        format!("The file {path} has been updated successfully.")
    );
    assert_eq!(
        edited.meta,
        Some(
            json!({ "path": path, "diffs": [{ "path": path, "oldText": "fn a() {}\nfn b() {}\n// touched", "newText": "fn a() {}\nfn c() {}\n// touched" }] })
        )
    );
    let all = host
        .call(
            "s1",
            cwd,
            "edit",
            json!({ "file_path": "a.rs", "old_string": "fn", "new_string": "pub fn", "replace_all": true }),
        )
        .await;
    assert_eq!(
        all.text(),
        format!("The file {path} has been updated. All occurrences were successfully replaced.")
    );
    let written = host
        .call(
            "s1",
            cwd,
            "write",
            json!({ "file_path": "a.rs", "content": "// replaced\n" }),
        )
        .await;
    assert_eq!(
        written.text(),
        format!("<path>{path}</path>\n<type>file</type>\n<content>\nUpdated file\n</content>")
    );
    assert_eq!(written.meta.as_ref().unwrap()["operation"], "update");
    assert_eq!(
        std::fs::read_to_string(cwd.join("a.rs")).unwrap(),
        "// replaced\n"
    );

    // 已读过的文件被外部删除：edit 返回 FS_NOT_FOUND，write 不再追加「re-read the file, then retry」
    std::fs::remove_file(cwd.join("a.rs")).unwrap();
    let missing_edit = host
        .call(
            "s1",
            cwd,
            "edit",
            json!({ "file_path": "a.rs", "old_string": "replaced", "new_string": "next" }),
        )
        .await;
    assert_eq!(missing_edit.error, fs_error("FS_NOT_FOUND"));
    assert_eq!(
        missing_edit.text(),
        format!("Error: cannot edit \"{shown}\": not found")
    );
    let missing_write = host
        .call(
            "s1",
            cwd,
            "write",
            json!({ "file_path": "a.rs", "content": "// recreate\n" }),
        )
        .await;
    assert_eq!(missing_write.error, fs_error("FS_STALE_VERSION"));
    assert_eq!(
        missing_write.text(),
        format!("Error: cannot write \"{shown}\": file no longer exists")
    );
}

#[tokio::test]
async fn a_confirmed_absence_only_allows_a_create() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path();
    let host = host(None).await;
    let shown = cwd.join("later.txt").to_string_lossy().into_owned();
    let missing = host
        .call("s1", cwd, "read", json!({ "file_path": "later.txt" }))
        .await;
    assert_eq!(
        missing.text(),
        format!("Error: cannot read \"{shown}\": not found")
    );
    assert_eq!(missing.error, fs_error("FS_NOT_FOUND"));
    // 确认不在的文件不能编辑；之后别人新建了它，按「没读过」拒绝覆盖
    let edit = host
        .call(
            "s1",
            cwd,
            "edit",
            json!({ "file_path": "later.txt", "old_string": "a", "new_string": "b" }),
        )
        .await;
    assert_eq!(
        edit.text(),
        format!("Error: cannot edit \"{shown}\": not found")
    );
    std::fs::write(cwd.join("later.txt"), "theirs").unwrap();
    let clobber = host
        .call(
            "s1",
            cwd,
            "write",
            json!({ "file_path": "later.txt", "content": "mine" }),
        )
        .await;
    assert_eq!(clobber.error, fs_error("FS_NOT_OBSERVED"));
    assert_eq!(
        std::fs::read_to_string(cwd.join("later.txt")).unwrap(),
        "theirs"
    );
}

#[tokio::test]
async fn arguments_and_windows_are_checked() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path();
    std::fs::create_dir(cwd.join("sub")).unwrap();
    std::fs::write(cwd.join("lines.txt"), "1\n2\n3\n").unwrap();
    let host = host(None).await;
    let call = |arguments: Value| host.call("s1", cwd, "read", arguments);

    let invalid = call(json!({})).await;
    assert_eq!(
        invalid.text(),
        "Error: invalid arguments: missing required property \"file_path\""
    );
    assert_eq!(
        invalid.error,
        Some(ToolErrorInfo::new("ToolArgsError", "INVALID_ARGS"))
    );
    let blank = call(json!({ "file_path": " " })).await;
    assert_eq!(blank.text(), "Error: file_path must be a non-empty string");
    assert_eq!(blank.error, None);
    let fraction = call(json!({ "file_path": "lines.txt", "offset": 1.5 })).await;
    assert_eq!(
        fraction.text(),
        "Error: invalid arguments: \"offset\" must be an integer"
    );
    assert_eq!(
        fraction.error,
        Some(ToolErrorInfo::new("ToolArgsError", "INVALID_ARGS"))
    );
    let zero = call(json!({ "file_path": "lines.txt", "offset": 0 })).await;
    assert_eq!(zero.text(), "Error: offset must be a positive integer");
    assert_eq!(zero.error, None);
    let over = call(json!({ "file_path": "lines.txt", "limit": 2001 })).await;
    assert_eq!(
        over.text(),
        "Error: limit must be less than or equal to 2000"
    );
    let directory = call(json!({ "file_path": "sub" })).await;
    assert_eq!(directory.error, fs_error("FS_NOT_REGULAR_FILE"));
    let past = call(json!({ "file_path": "lines.txt", "offset": 9 })).await;
    assert_eq!(past.error, fs_error("FS_NOT_FOUND"));
    let page = call(json!({ "file_path": "lines.txt", "offset": 2, "limit": 1 })).await;
    assert!(
        page.text()
            .ends_with("2: 2\n\n(Showing lines 2-2 of 3. Use offset=3 to continue.)\n</content>"),
        "{}",
        page.text()
    );
    let same = host
        .call(
            "s1",
            cwd,
            "edit",
            json!({ "file_path": "lines.txt", "old_string": "1", "new_string": "1" }),
        )
        .await;
    assert_eq!(same.text(), "Error: old_string and new_string must differ");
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
