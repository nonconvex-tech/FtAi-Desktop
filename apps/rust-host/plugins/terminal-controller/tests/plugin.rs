//! 插件层：宿主组合给的配置、登记的宿主协议方法、按名字传的参数、起终端的目录，以及会话归档、插件停用时结束终端。

use std::path::Path;
use std::sync::Arc;

use ftai_agent::remote::EngineConfig;
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_workspace::types::{SessionActivityRequest, WorkspaceSessionStop};
use ftai_remote::{REMOTE, Remote, RemoteError};
use serde_json::{Value, json};

/// 带 Agent 核心（终端的目录从它取）与本插件的宿主。
async fn host(home: &Path, remote: Arc<Remote>, config: Value) -> App {
    let app = App::new();
    app.context().provide(REMOTE, remote).unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.to_path_buf(),
        agents_home: home.join("agents-home"),
        default_cwd: home.to_path_buf(),
        http: reqwest::Client::new(),
    }))
    .unwrap();
    app.register(ftai_plugin_terminal_controller::plugin())
        .unwrap();
    app.compose(&[("agent", Value::Null), ("terminal-controller", config)])
        .unwrap();
    assert_eq!(app.settled("agent").await.unwrap(), PluginStatus::Active);
    app
}

#[tokio::test(flavor = "multi_thread")]
async fn the_plugin_registers_terminal_methods_and_archiving_a_session_ends_its_terminals() {
    let home = tempfile::tempdir().unwrap();
    let remote = Arc::new(Remote::default());
    let app = host(
        home.path(),
        remote.clone(),
        json!({ "env": { "COLORTERM": "truecolor" }, "scrollback": 5000, "maxInputBytes": 1048576 }),
    )
    .await;
    assert_eq!(
        app.settled("terminal-controller").await.unwrap(),
        PluginStatus::Active
    );
    // 本插件的 10 个方法（其余是 Agent 核心的）
    let registered = remote.method_count();
    // 归档没有终端的会话也照常
    app.context()
        .parallel::<WorkspaceSessionStop, RemoteError>(SessionActivityRequest {
            session_id: "no-terminals".into(),
        })
        .await;
    app.disable("terminal-controller").unwrap();
    assert_eq!(registered - remote.method_count(), 10);

    // 配置不合格时插件起不来
    let app = host(
        home.path(),
        Arc::new(Remote::default()),
        json!({ "cleanupRetryMs": 0 }),
    )
    .await;
    assert_ne!(
        app.settled("terminal-controller").await.unwrap(),
        PluginStatus::Active
    );
}

#[tokio::test]
async fn terminals_start_in_the_directory_the_agent_core_resolves_without_recording_it() {
    use ftai_agent::remote::ENGINE;
    use ftai_plugin_terminal_controller::SessionWorkingDirectories;
    use ftai_plugin_terminal_controller::controller::SessionDirectories;
    use ftai_session::{Event, Header, SessionStore, now_millis};

    let dir = tempfile::tempdir().unwrap();
    // 核心记下的是 realpath
    let home = std::fs::canonicalize(dir.path()).unwrap();
    let app = host(&home, Arc::new(Remote::default()), json!({})).await;
    let (project, fallback, switched) = (
        home.join("project"),
        home.join("fallback"),
        home.join("switched"),
    );
    for path in [&project, &fallback, &switched] {
        std::fs::create_dir(path).unwrap();
    }
    let session = |id: &str, cwd: &Path, events: Vec<Event>| {
        let mut writer = SessionStore::new(&home)
            .create_writer(Header::new(id, now_millis(), Some(&cwd.to_string_lossy())))
            .unwrap();
        writer.append(events).unwrap();
        writer
    };
    let change = |cwd: &Path| Event::new("working-directory/change", json!({ "cwd": cwd }));
    // s1 切换到过的目录已经不在；s2 在托管 worktree 目录下，也已经不在
    let moved = home.join("moved");
    drop(session("s1", &project, vec![change(&moved)]));
    drop(session(
        "s2",
        &home.join("worktrees/repo-1"),
        vec![Event::new("session/title", json!({ "title": "t" }))],
    ));
    // s3 由另一个宿主（0.12）开着：写句柄留着
    let mut held = session(
        "s3",
        &project,
        vec![Event::new("session/title", json!({ "title": "t" }))],
    );
    let directories =
        SessionWorkingDirectories::new(app.context().get(ENGINE).unwrap(), fallback.clone());

    // 切换过的目录优先于会话头；还不存在的会话用宿主的目录
    assert_eq!(directories.current("s1"), moved.to_string_lossy());
    assert_eq!(directories.current("missing"), fallback.to_string_lossy());
    // 起进程前：不在了时退回项目目录，但不记下（那一笔由持有会话的宿主在下一步记）
    assert_eq!(
        directories.ensure("s1").await.unwrap(),
        project.to_string_lossy()
    );
    assert_eq!(directories.current("s1"), moved.to_string_lossy());
    // 托管 worktree 下的不在了时报错，起不了终端
    assert!(
        directories
            .ensure("s2")
            .await
            .unwrap_err()
            .message
            .contains("does not exist")
    );
    assert_eq!(
        directories.ensure("missing").await.unwrap(),
        fallback.to_string_lossy()
    );
    // 另一个宿主之后换了目录：起进程前从磁盘现读，不用核心先前读进内存的
    assert_eq!(
        directories.ensure("s3").await.unwrap(),
        project.to_string_lossy()
    );
    held.append(vec![change(&switched)]).unwrap();
    assert_eq!(
        directories.ensure("s3").await.unwrap(),
        switched.to_string_lossy()
    );
}

/// 经宿主协议调一次方法，返回结果。
#[cfg(unix)]
async fn call(remote: &Arc<Remote>, method: &str, params: Value) -> Value {
    use tokio::sync::mpsc;
    let (to_host, mut incoming) = mpsc::unbounded_channel::<String>();
    let (outgoing, mut from_host) = mpsc::unbounded_channel();
    let lines = futures::stream::poll_fn(move |cx| incoming.poll_recv(cx));
    tokio::spawn(ftai_remote::serve_connection(
        remote.clone(),
        Box::pin(lines),
        outgoing,
    ));
    to_host
        .send(json!({ "id": 1, "method": method, "params": params }).to_string())
        .unwrap();
    let frame: Value = serde_json::from_str(&from_host.recv().await.unwrap()).unwrap();
    assert_eq!(frame.get("error"), None, "{method}");
    frame["result"].clone()
}

/// 会话名下的终端数。
#[cfg(unix)]
async fn terminals(remote: &Arc<Remote>, session_id: &str) -> usize {
    call(remote, "terminal.list", json!({ "sessionId": session_id }))
        .await
        .as_array()
        .unwrap()
        .len()
}

/// 停用插件（「功能」页停用终端时，这一行绑着本插件）结束全部会话的终端进程，再启用后照常新建（真实的 PTY）。
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn disabling_the_plugin_ends_every_terminal() {
    use std::os::unix::fs::PermissionsExt;

    let home = tempfile::tempdir().unwrap();
    // shell 记下自己的进程号再换成长睡，停用后据此核对进程都已结束
    let pids = home.path().join("pids");
    std::fs::create_dir(&pids).unwrap();
    let shell = home.path().join("shell.sh");
    std::fs::write(
        &shell,
        format!(
            "#!/bin/sh\necho $$ > \"{}/$$\"\nexec sleep 600\n",
            pids.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();
    let remote = Arc::new(Remote::default());
    let app = host(
        home.path(),
        remote.clone(),
        json!({ "shell": { "path": shell, "name": "sh" }, "unattendedTimeoutMs": 0 }),
    )
    .await;
    assert_eq!(
        app.settled("terminal-controller").await.unwrap(),
        PluginStatus::Active
    );
    let create = |session_id: &str, id: &str| {
        call(
            &remote,
            "terminal.create",
            json!({ "sessionId": session_id, "id": id, "cols": 80, "rows": 24 }),
        )
    };
    create("s1", "a").await;
    create("s1", "b").await;
    create("s2", "a").await;
    let started: Vec<libc::pid_t> = eventually(|| {
        let pids: Vec<libc::pid_t> = std::fs::read_dir(&pids)
            .unwrap()
            .map(|entry| {
                entry
                    .unwrap()
                    .file_name()
                    .to_str()
                    .unwrap()
                    .parse()
                    .unwrap()
            })
            .collect();
        (pids.len() == 3).then_some(pids)
    })
    .await;

    app.set_enabled("terminal-controller", false).unwrap();
    // 撤销是同步的，进程在后台结束
    eventually(|| {
        // SAFETY: 信号 0 只探测进程在不在
        let alive = started
            .iter()
            .filter(|pid| unsafe { libc::kill(**pid, 0) } == 0)
            .count();
        (alive == 0).then_some(())
    })
    .await;

    app.set_enabled("terminal-controller", true).unwrap();
    assert_eq!(
        app.settled("terminal-controller").await.unwrap(),
        PluginStatus::Active
    );
    assert_eq!(terminals(&remote, "s1").await, 0);
    create("s1", "c").await;
    assert_eq!(terminals(&remote, "s1").await, 1);
    app.disable("terminal-controller").unwrap();
}

/// 等到 `check` 给出值（最多 10 秒）。
#[cfg(unix)]
async fn eventually<T>(mut check: impl FnMut() -> Option<T>) -> T {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        if let Some(value) = check() {
            return value;
        }
        assert!(std::time::Instant::now() < deadline, "timed out");
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}
