//! 插件一层，照 0.12 的 tests/service.test.ts：工具注册表与宿主协议加本插件。默认开着时挂上说明、索引与两个工具，
//! 工具按会话头的目录找记忆；关掉时撤下并记进 memories.json；memories.json 写坏了时不开；每一步开始时重读开关与索引。

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use ftai_agent::registry::{Assemble, TOOLS, ToolRegistry, ToolResult};
use ftai_ext::{
    AgentCreated, AgentCreatedPoint, AgentRef, AgentSource, PreStep, PreStepDecision, PreStepPoint,
    SessionDisposed, ToolExecution,
};
use ftai_framework::{App, PluginStatus};
use ftai_plugin_memory::slug::memory_root;
use ftai_remote::{REMOTE, Remote, RemoteError, serve_connection};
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

    async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.next_id;
        self.next_id += 1;
        self.to_host
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        let frame = tokio::time::timeout(Duration::from_secs(5), self.from_host.recv())
            .await
            .unwrap()
            .unwrap();
        let frame: Value = serde_json::from_str(&frame).unwrap();
        match frame.get("error") {
            Some(error) => Err(error.clone()),
            None => Ok(frame["result"].clone()),
        }
    }
}

struct Harness {
    _dir: tempfile::TempDir,
    app: App,
    registry: Arc<ToolRegistry>,
    client: Client,
    home: PathBuf,
    ftai_home: PathBuf,
    state_path: PathBuf,
}

async fn harness(memories_json: Option<&str>) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().to_path_buf();
    let ftai_home = home.join(".ftai");
    let state_path = home.join(".host/memories.json");
    if let Some(text) = memories_json {
        std::fs::create_dir_all(home.join(".host")).unwrap();
        std::fs::write(&state_path, text).unwrap();
    }
    let app = App::new();
    let registry = Arc::new(ToolRegistry::default());
    let remote = Arc::new(Remote::default());
    app.context().provide(TOOLS, registry.clone()).unwrap();
    app.context().provide(REMOTE, remote.clone()).unwrap();
    app.register(ftai_plugin_memory::plugin()).unwrap();
    app.compose(&[(
        "memory",
        json!({ "ftaiHome": ftai_home, "statePath": state_path }),
    )])
    .unwrap();
    assert_eq!(app.settled("memory").await.unwrap(), PluginStatus::Active);
    Harness {
        _dir: dir,
        app,
        registry,
        client: Client::connect(remote),
        home,
        ftai_home,
        state_path,
    }
}

fn agent(id: &str, cwd: Option<&Path>) -> AgentRef {
    AgentRef {
        id: id.into(),
        cwd: cwd.map(|cwd| cwd.to_string_lossy().into_owned()),
    }
}

struct Assembled {
    policy: bool,
    index: Option<String>,
    tools: Vec<String>,
}

impl Harness {
    async fn created(&self, agent: &AgentRef) {
        self.app
            .context()
            .serial::<AgentCreatedPoint, RemoteError>(AgentCreated {
                agent: agent.clone(),
                source: AgentSource::Startup,
            })
            .await
            .unwrap();
    }

    async fn pre_step(&self, agent: &AgentRef) {
        let decision = self
            .app
            .context()
            .waterfall::<PreStepPoint, _, _>(
                PreStep {
                    agent: agent.clone(),
                    turn: 1,
                    step: 1,
                    claimed: Vec::new(),
                },
                |_| async {
                    PreStepDecision::Enter {
                        messages: Vec::new(),
                    }
                },
            )
            .await;
        assert_eq!(
            decision,
            PreStepDecision::Enter {
                messages: Vec::new()
            }
        );
    }

    /// 这一步组装出的说明、索引与记忆工具；`cwd` 是会话当前的工作目录。
    fn assembled(&self, session_id: &str, cwd: &Path) -> Assembled {
        let tools = self.registry.view(session_id);
        let input = Assemble {
            session_id,
            cwd,
            events: &[],
            tools: &tools,
            deferred: &[],
        };
        Assembled {
            policy: self.registry.system_prompt(&input).contains("## Memory"),
            index: self
                .registry
                .contexts(&input)
                .into_iter()
                .find(|context| context.name == "ftai:memory-index")
                .map(|context| context.text),
            tools: tools
                .iter()
                .map(|tool| tool.schema.name.clone())
                .filter(|name| name.starts_with("memory_"))
                .collect(),
        }
    }

    async fn call(&self, name: &str, args: Value, agent: &AgentRef, cwd: &Path) -> ToolResult {
        let tool = self
            .registry
            .view(&agent.id)
            .into_iter()
            .find(|tool| tool.schema.name == name)
            .expect("tool registered");
        tool.executor
            .execute(
                ToolExecution {
                    root_call_id: None,
                    token: "token".into(),
                    call_id: "call".into(),
                    name: name.into(),
                    arguments: args.to_string(),
                    agent: agent.clone(),
                    model: None,
                },
                cwd.to_owned(),
            )
            .await
    }
}

#[tokio::test]
async fn on_by_default_with_policy_index_and_tools_and_writes_show_in_the_next_step() {
    let mut h = harness(None).await;
    let project = h.home.join("repo");
    let caller = agent("session-1", Some(&project));
    h.created(&caller).await;
    assert_eq!(
        h.client.call("ftaiMemory.isEnabled", Value::Null).await,
        Ok(json!(true))
    );
    let before = h.assembled("session-1", &project);
    assert!(before.policy);
    let mut tools = before.tools.clone();
    tools.sort();
    assert_eq!(tools, ["memory_read", "memory_write"]);
    // 读与相邻的并发安全调用一起跑，写独占
    let concurrent = ["memory_read", "memory_write"].map(|name| {
        h.registry
            .view("session-1")
            .into_iter()
            .find(|tool| tool.schema.name == name)
            .unwrap()
            .executor
            .concurrency_safe("{}")
    });
    assert_eq!(concurrent, [true, false]);
    let index = before.index.unwrap();
    assert!(index.contains(&format!(
        "Project memory directory (scope: `project`): `{}`",
        memory_root(&h.ftai_home, &project).display()
    )));
    assert!(index.contains("# Memory index\n\n\n========="));

    let written = h
        .call(
            "memory_write",
            json!({
                "operation": "upsert", "name": "reply-style", "title": "Reply style",
                "description": "The user prefers concise answers.", "memory_type": "user", "content": "Keep answers short.",
            }),
            &caller,
            &project,
        )
        .await;
    assert_eq!(written.error, None);
    assert_eq!(
        serde_json::from_str::<Value>(&written.text()).unwrap(),
        json!({ "path": "reply-style.md", "action": "created", "redacted": false })
    );
    let index_file =
        std::fs::read_to_string(memory_root(&h.ftai_home, &project).join("MEMORY.md")).unwrap();
    assert!(index_file.contains("[Reply style](reply-style.md)"));
    assert!(
        h.assembled("session-1", &project)
            .index
            .unwrap()
            .contains("- [Reply style](reply-style.md) — The user prefers concise answers.")
    );

    let read = h
        .call(
            "memory_read",
            json!({ "path": "reply-style.md" }),
            &caller,
            &project,
        )
        .await;
    let read: Value = serde_json::from_str(&read.text()).unwrap();
    assert_eq!(read["path"], "reply-style.md");
    assert_eq!(read["start_line_number"], 1);
    assert_eq!(read["truncated"], false);
}

#[tokio::test]
async fn memories_belong_to_the_session_project_or_else_the_working_directory() {
    let h = harness(None).await;
    let project = h.home.join("repo");
    let default_directory = h.home.join("Documents/FtAi");
    let save = json!({ "operation": "upsert", "name": "note", "title": "Note", "description": "A note.", "memory_type": "reference", "content": "x" });
    // 会话头的目录优先于当前工作目录（worktree 会话与项目共用一份）
    let worktree = h.home.join("worktrees/repo-1");
    h.call(
        "memory_write",
        save.clone(),
        &agent("repo", Some(&project)),
        &worktree,
    )
    .await;
    h.call(
        "memory_write",
        save,
        &agent("chat", None),
        &default_directory,
    )
    .await;
    let note = |root: PathBuf| std::fs::read_to_string(root.join("note.md")).unwrap();
    assert!(note(memory_root(&h.ftai_home, &project)).contains("name: note"));
    assert!(note(memory_root(&h.ftai_home, &default_directory)).contains("name: note"));
    assert!(!memory_root(&h.ftai_home, &worktree).exists());
}

#[tokio::test]
async fn tool_errors_are_explained_to_the_model() {
    let h = harness(None).await;
    let project = h.home.join("repo");
    let caller = agent("session-1", Some(&project));
    let missing = h
        .call(
            "memory_write",
            json!({ "operation": "upsert", "name": "a", "title": "A", "description": "A.", "memory_type": "user" }),
            &caller,
            &project,
        )
        .await;
    assert!(missing.is_error);
    assert_eq!(missing.error, None);
    assert_eq!(missing.text(), "Error: upsert requires content");
    let bad_name = h
        .call(
            "memory_write",
            json!({ "operation": "delete", "name": "../x" }),
            &caller,
            &project,
        )
        .await;
    assert!(
        bad_name
            .text()
            .contains("memory name '../x' must be 1-80 bytes"),
        "{}",
        bad_name.text()
    );
}

#[tokio::test]
async fn turning_off_removes_everything_and_is_saved_and_turning_on_restores() {
    let mut h = harness(None).await;
    let project = h.home.join("repo");
    let caller = agent("session-1", Some(&project));
    h.created(&caller).await;
    assert_eq!(
        h.client
            .call("ftaiMemory.setEnabled", json!({ "enabled": false }))
            .await,
        Ok(Value::Null)
    );
    let saved: Value =
        serde_json::from_str(&std::fs::read_to_string(&h.state_path).unwrap()).unwrap();
    assert_eq!(saved, json!({ "enabled": false }));
    assert_eq!(
        h.client.call("ftaiMemory.isEnabled", Value::Null).await,
        Ok(json!(false))
    );
    let off = h.assembled("session-1", &project);
    assert!(!off.policy);
    assert_eq!(off.index, None);
    assert!(off.tools.is_empty());
    assert_eq!(
        h.client
            .call("ftaiMemory.setEnabled", json!({ "enabled": true }))
            .await,
        Ok(Value::Null)
    );
    assert_eq!(h.assembled("session-1", &project).tools.len(), 2);
}

#[tokio::test]
async fn false_or_broken_memories_json_keeps_memory_off() {
    let mut h = harness(Some(r#"{"enabled":false}"#)).await;
    assert_eq!(
        h.client.call("ftaiMemory.isEnabled", Value::Null).await,
        Ok(json!(false))
    );
    drop(h);

    let mut h = harness(Some("{oops")).await;
    let error = h
        .client
        .call("ftaiMemory.isEnabled", Value::Null)
        .await
        .unwrap_err();
    assert_eq!(error["code"], "ftai-memory/state-unreadable");
    let error = h
        .client
        .call("ftaiMemory.setEnabled", json!({ "enabled": true }))
        .await
        .unwrap_err();
    assert_eq!(error["code"], "ftai-memory/state-unreadable");
    assert!(
        h.assembled("session-1", &h.home.join("repo"))
            .tools
            .is_empty()
    );
}

#[tokio::test]
async fn each_step_rereads_the_switch_and_the_index() {
    let h = harness(None).await;
    let project = h.home.join("repo");
    let caller = agent("session-1", Some(&project));
    h.created(&caller).await;

    // 开关文件在插件之外被改成关：下一步起撤下
    std::fs::create_dir_all(h.state_path.parent().unwrap()).unwrap();
    std::fs::write(&h.state_path, r#"{"enabled":false}"#).unwrap();
    h.pre_step(&caller).await;
    assert!(h.assembled("session-1", &project).tools.is_empty());
    std::fs::write(&h.state_path, r#"{"enabled":true}"#).unwrap();
    h.pre_step(&caller).await;

    // 别的对话写进这个项目的记忆：这一步开始时重读，取值时就是新的
    let root = memory_root(&h.ftai_home, &project);
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(
        root.join("MEMORY.md"),
        "# Memory index\n\n- [Other](other.md) — Written elsewhere.\n",
    )
    .unwrap();
    assert!(
        !h.assembled("session-1", &project)
            .index
            .unwrap_or_default()
            .contains("[Other]")
    );
    h.pre_step(&caller).await;
    assert!(
        h.assembled("session-1", &project)
            .index
            .unwrap()
            .contains("[Other](other.md)")
    );
}

#[tokio::test]
async fn sessions_without_a_project_get_their_index_after_the_first_step_starts() {
    let h = harness(None).await;
    let cwd = h.home.join("Documents/FtAi");
    let caller = agent("chat", None);
    h.created(&caller).await;
    // 第一步取值时账号索引已就绪，但项目记忆目录还没读过：按工作目录记下目录，这一步开始时读
    let before = h.assembled("chat", &cwd).index.unwrap_or_default();
    assert!(before.contains("ACCOUNT_MEMORY_INDEX BEGINS"));
    assert!(!before.contains("========= MEMORY_INDEX BEGINS ========="));
    h.pre_step(&caller).await;
    let after = h.assembled("chat", &cwd).index.unwrap();
    assert!(after.contains("ACCOUNT_MEMORY_INDEX BEGINS"));
    assert!(after.contains(&memory_root(&h.ftai_home, &cwd).display().to_string()));
}

#[tokio::test]
async fn a_disposed_session_forgets_its_memory_directory_until_it_is_created_again() {
    let h = harness(None).await;
    let project = h.home.join("repo");
    let worktree = h.home.join("worktrees/repo-1");
    let caller = agent("repo", Some(&project));
    let project_index = || {
        h.assembled("repo", &worktree).index.is_some_and(|index| {
            index.contains(&memory_root(&h.ftai_home, &project).display().to_string())
        })
    };
    h.created(&caller).await;
    assert!(project_index());
    // 卸下后不再留着按会话头记下的目录；再进内存时 agent/created 重新记下
    h.app
        .context()
        .emit::<SessionDisposed>("repo".to_owned())
        .await;
    assert!(!project_index());
    h.created(&caller).await;
    assert!(project_index());
}

/// 插件运行中被重新启用（「功能」开关、依赖撤销后回来）：已在内存里的会话不会再发 agent/created，启用时照会话头补记目录，
/// 不退回当前工作目录。
#[tokio::test]
async fn re_enabling_picks_up_sessions_already_in_memory() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let ftai_home = home.join(".ftai");
    let project = home.join("repo");
    let worktree = home.join("worktrees/repo-1");
    std::fs::create_dir_all(&project).unwrap();
    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    app.context()
        .provide(
            ftai_llm::routes::LLM,
            Arc::new(ftai_llm::routes::ModelRoutes::default()),
        )
        .unwrap();
    app.register(ftai_agent::remote::plugin(
        ftai_agent::remote::EngineConfig {
            data_home: home.join(".host"),
            agents_home: home.join("agents"),
            default_cwd: home.to_path_buf(),
            http: ftai_llm::http_client().unwrap(),
        },
    ))
    .unwrap();
    app.register(ftai_plugin_memory::plugin()).unwrap();
    app.compose_except(
        &[
            ("agent", Value::Null),
            (
                "memory",
                json!({ "ftaiHome": ftai_home, "statePath": home.join(".host/memories.json") }),
            ),
        ],
        &["memory"],
    )
    .unwrap();
    assert_eq!(app.settled("agent").await.unwrap(), PluginStatus::Active);
    let engine = app.context().get(ftai_agent::remote::ENGINE).unwrap();
    let registry = app.context().get(TOOLS).unwrap();
    let _session = engine
        .create("repo", Some(&project.to_string_lossy()))
        .await
        .unwrap();

    app.set_enabled("memory", true).unwrap();
    assert_eq!(app.settled("memory").await.unwrap(), PluginStatus::Active);
    let root = memory_root(&ftai_home, &project).display().to_string();
    let project_index = || {
        let input = Assemble {
            session_id: "repo",
            cwd: &worktree,
            events: &[],
            tools: &[],
            deferred: &[],
        };
        registry
            .contexts(&input)
            .into_iter()
            .any(|context| context.name == "ftai:memory-index" && context.text.contains(&root))
    };
    for _ in 0..100 {
        if project_index() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(project_index());
}

#[tokio::test]
async fn settings_list_read_and_delete_a_project_memories_and_the_next_step_sees_it() {
    let mut h = harness(None).await;
    let project = h.home.join("repo");
    let caller = agent("session-1", Some(&project));
    h.created(&caller).await;
    let folder = project.to_string_lossy().into_owned();
    assert_eq!(
        h.client
            .call("ftaiMemory.list", json!({ "project": folder }))
            .await,
        Ok(json!([]))
    );
    for (name, title) in [("pnpm", "Package manager"), ("tone", "Reply tone")] {
        h.call(
            "memory_write",
            json!({ "operation": "upsert", "name": name, "title": title, "description": format!("About {name}."), "memory_type": "feedback", "content": format!("Use {name}."), "why": "Asked.", "how_to_apply": "Always." }),
            &caller,
            &project,
        )
        .await;
    }
    assert_eq!(
        h.client
            .call("ftaiMemory.list", json!({ "project": folder }))
            .await,
        Ok(json!([
            { "name": "pnpm", "title": "Package manager", "description": "About pnpm." },
            { "name": "tone", "title": "Reply tone", "description": "About tone." },
        ]))
    );
    // 查看时去掉 YAML 头
    assert_eq!(
        h.client
            .call(
                "ftaiMemory.read",
                json!({ "project": folder, "name": "pnpm" })
            )
            .await,
        Ok(
            json!({ "content": "Use pnpm.\n\n**Why:** Asked.\n\n**How to apply:** Always.\n", "truncated": false })
        )
    );
    h.client
        .call(
            "ftaiMemory.delete",
            json!({ "project": folder, "name": "pnpm" }),
        )
        .await
        .unwrap();
    assert!(!memory_root(&h.ftai_home, &project).join("pnpm.md").exists());
    let index = h.assembled("session-1", &project).index.unwrap();
    assert!(!index.contains("pnpm.md") && index.contains("tone.md"));
    // 名字不对：操作失败
    let error = h
        .client
        .call(
            "ftaiMemory.read",
            json!({ "project": folder, "name": "../x" }),
        )
        .await
        .unwrap_err();
    assert_eq!(error["code"], "ftai-memory/operation-failed");

    // 关掉记忆后仍能清空
    h.client
        .call("ftaiMemory.setEnabled", json!({ "enabled": false }))
        .await
        .unwrap();
    h.client
        .call("ftaiMemory.clear", json!({ "project": folder }))
        .await
        .unwrap();
    assert_eq!(
        h.client
            .call("ftaiMemory.list", json!({ "project": folder }))
            .await,
        Ok(json!([]))
    );
    assert!(!memory_root(&h.ftai_home, &project).join("tone.md").exists());
}

#[tokio::test]
async fn memory_tools_reject_invalid_schema_arguments_with_invalid_args() {
    let h = harness(None).await;
    let project = h.home.join("repo");
    let caller = agent("session-1", Some(&project));
    let call_raw = |name: &str, raw: &str| {
        let tool = h
            .registry
            .view(&caller.id)
            .into_iter()
            .find(|tool| tool.schema.name == name)
            .expect("tool registered");
        let caller = caller.clone();
        let project = project.clone();
        let name = name.to_owned();
        let raw = raw.to_owned();
        async move {
            tool.executor
                .execute(
                    ToolExecution {
                        root_call_id: None,
                        token: "token".into(),
                        call_id: "call".into(),
                        name,
                        arguments: raw,
                        agent: caller,
                        model: None,
                    },
                    project,
                )
                .await
        }
    };

    for (name, raw, snippet) in [
        ("memory_read", "{}", "path"),
        ("memory_read", "not json", "arguments"),
        (
            "memory_read",
            r#"{"path":"MEMORY.md","line_offset":"1"}"#,
            "line_offset",
        ),
        ("memory_write", r#"{"operation":"upsert"}"#, "name"),
        (
            "memory_write",
            r#"{"operation":"bad","name":"a"}"#,
            "operation",
        ),
        (
            "memory_write",
            r#"{"operation":"upsert","name":"a","memory_type":"bad"}"#,
            "memory_type",
        ),
    ] {
        let result = call_raw(name, raw).await;
        assert!(result.is_error, "{name} {raw}");
        assert_eq!(
            result
                .error
                .as_ref()
                .map(|e| (e.name.as_str(), e.code.as_str())),
            Some(("ToolArgsError", "INVALID_ARGS")),
            "{name} {raw}"
        );
        assert!(result.text().contains(snippet), "{}", result.text());
    }
}

/// 接上 Agent 核心且会话未绑定项目目录时，首步就能用核心的默认工作目录拿到记忆索引。
#[tokio::test]
async fn step_one_resolves_default_root_when_agent_cwd_is_none() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let ftai_home = home.join(".ftai");
    let default_cwd = home.join("default-workspace");
    std::fs::create_dir_all(&default_cwd).unwrap();
    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    app.context()
        .provide(
            ftai_llm::routes::LLM,
            Arc::new(ftai_llm::routes::ModelRoutes::default()),
        )
        .unwrap();
    app.register(ftai_agent::remote::plugin(
        ftai_agent::remote::EngineConfig {
            data_home: home.join(".host"),
            agents_home: home.join("agents"),
            default_cwd: default_cwd.clone(),
            http: ftai_llm::http_client().unwrap(),
        },
    ))
    .unwrap();
    app.register(ftai_plugin_memory::plugin()).unwrap();
    app.compose(&[
        ("agent", Value::Null),
        (
            "memory",
            json!({ "ftaiHome": ftai_home, "statePath": home.join(".host/memories.json") }),
        ),
    ])
    .unwrap();
    for name in ["agent", "memory"] {
        assert_eq!(
            app.settled(name).await.unwrap(),
            PluginStatus::Active,
            "{name}"
        );
    }

    let engine = app.context().get(ftai_agent::remote::ENGINE).unwrap();
    let registry = app.context().get(TOOLS).unwrap();
    let _session = engine.create("chat-none", None).await.unwrap();
    app.context()
        .serial::<AgentCreatedPoint, RemoteError>(AgentCreated {
            agent: agent("chat-none", None),
            source: AgentSource::Startup,
        })
        .await
        .unwrap();
    let expected_root = memory_root(&ftai_home, &default_cwd).display().to_string();
    let input = Assemble {
        session_id: "chat-none",
        cwd: &default_cwd,
        events: &[],
        tools: &[],
        deferred: &[],
    };
    let index = registry
        .contexts(&input)
        .into_iter()
        .find(|context| context.name == "ftai:memory-index")
        .map(|context| context.text)
        .expect("step 1 must have memory index when agent.cwd is None");
    assert!(index.contains(&expected_root), "{index}");
}

#[tokio::test]
async fn delete_ignores_extra_upsert_fields_and_schema_avoids_repetitive_prefixes() {
    let h = harness(None).await;
    let project = h.home.join("repo");
    let caller = agent("session-1", Some(&project));
    h.created(&caller).await;

    let write_schema = h
        .registry
        .view("session-1")
        .into_iter()
        .find(|tool| tool.schema.name == "memory_write")
        .unwrap()
        .schema;
    let schema_json = write_schema.parameters.to_string();
    assert!(!schema_json.contains("Upsert only:"), "{schema_json}");
    assert!(write_schema.description.contains("ignores extra fields"));

    let created = h
        .call(
            "memory_write",
            json!({
                "operation": "upsert",
                "name": "temp-note",
                "title": "Temp note",
                "description": "Short-lived note.",
                "memory_type": "reference",
                "content": "hello",
            }),
            &caller,
            &project,
        )
        .await;
    assert!(!created.is_error, "{}", created.text());

    // delete 传了多余的 upsert 字段时仍按设计忽略并成功删除
    let deleted = h
        .call(
            "memory_write",
            json!({
                "operation": "delete",
                "name": "temp-note",
                "title": "Ignored",
                "content": "Ignored",
            }),
            &caller,
            &project,
        )
        .await;
    assert!(!deleted.is_error, "{}", deleted.text());
    assert!(
        !memory_root(&h.ftai_home, &project)
            .join("temp-note.md")
            .exists()
    );
}

#[tokio::test]
async fn account_memory_shares_across_projects_and_isolates_by_user_with_local_fallback() {
    use ftai_plugin_ftai_account::UserChanged;
    use ftai_plugin_memory::slug::account_memory_root;

    let mut h = harness(None).await;
    let repo_a = h.home.join("repo-a");
    let repo_b = h.home.join("repo-b");
    let caller_a = agent("session-a", Some(&repo_a));
    let caller_b = agent("session-b", Some(&repo_b));
    h.created(&caller_a).await;
    h.created(&caller_b).await;

    // 未登录时使用 local 槽位
    assert_eq!(
        h.client.call("ftaiMemory.accountInfo", Value::Null).await,
        Ok(json!({ "slot": "local", "signedIn": false }))
    );

    let written = h
        .call(
            "memory_write",
            json!({
                "scope": "account",
                "operation": "upsert",
                "name": "tone",
                "title": "Tone preference",
                "description": "Prefer direct answers.",
                "memory_type": "user",
                "content": "Give the conclusion first.",
            }),
            &caller_a,
            &repo_a,
        )
        .await;
    assert!(!written.is_error, "{}", written.text());
    assert!(
        account_memory_root(&h.ftai_home, None)
            .join("tone.md")
            .exists()
    );

    // 另一个项目会话直接从账号全局索引里看到这条记忆，并可用 scope: account 读取
    let index_b = h.assembled("session-b", &repo_b).index.unwrap();
    assert!(index_b.contains("[Tone preference](tone.md)"));
    let read_b = h
        .call(
            "memory_read",
            json!({ "scope": "account", "path": "tone.md" }),
            &caller_b,
            &repo_b,
        )
        .await;
    assert!(!read_b.is_error, "{}", read_b.text());
    assert!(read_b.text().contains("Give the conclusion first."));

    // 管理协议可按 scope: account 列出
    let listed = h
        .client
        .call("ftaiMemory.list", json!({ "scope": "account" }))
        .await
        .unwrap();
    assert_eq!(listed.as_array().unwrap().len(), 1);

    // 切换到已登录账号后，槽位切换为 u-alice，与 local 严格隔离
    h.app
        .context()
        .emit::<UserChanged>(Some("alice".to_owned()))
        .await;
    assert_eq!(
        h.client.call("ftaiMemory.accountInfo", Value::Null).await,
        Ok(json!({ "slot": "u-alice", "signedIn": true }))
    );
    let alice_index = h.assembled("session-a", &repo_a).index.unwrap();
    assert!(!alice_index.contains("[Tone preference](tone.md)"));
    assert_eq!(
        h.client
            .call("ftaiMemory.list", json!({ "scope": "account" }))
            .await,
        Ok(json!([]))
    );

    // 退出登录切回 local，原有 local 记忆仍在
    h.app.context().emit::<UserChanged>(None).await;
    let back_index = h.assembled("session-a", &repo_a).index.unwrap();
    assert!(back_index.contains("[Tone preference](tone.md)"));
}

#[tokio::test]
async fn consolidation_preview_apply_backup_stale_and_auto_gates() {
    use ftai_ext::GenerateRequest;
    use ftai_plugin_memory::FTAI_MEMORY;
    use ftai_plugin_memory::consolidate::{
        ConsolidationError, ConsolidationModel, ConsolidationPolicy, apply_plan_locked,
        should_auto_consolidate,
    };
    use ftai_plugin_memory::manage::MemoryScope;
    use ftai_plugin_memory::state::ScopeConsolidationStats;
    use ftai_plugin_memory::store::StoreStats;
    use futures::stream::{self, BoxStream};

    struct StaticModel(String);
    impl ConsolidationModel for StaticModel {
        fn stream(&self, _request: GenerateRequest) -> BoxStream<'static, Value> {
            let text = self.0.clone();
            Box::pin(stream::iter(vec![
                json!({
                    "type": "block-end",
                    "index": 0,
                    "block": { "type": "text", "text": text }
                }),
                json!({ "type": "done" }),
            ]))
        }
    }

    // 1. 定期整理门禁校验
    let policy = ConsolidationPolicy::default();
    let now = 10 * 24 * 60 * 60 * 1000u64;
    let stats = StoreStats {
        entry_count: 6,
        total_bytes: 20_000,
    };
    let scope_stats = ScopeConsolidationStats {
        last_consolidated_at: Some(now - 8 * 24 * 60 * 60 * 1000),
        writes_since_last_consolidation: 5,
        last_summary: None,
    };
    assert!(should_auto_consolidate(&stats, &scope_stats, now, &policy));
    // 条目不足或写入不足或未满冷却期均不触发
    assert!(!should_auto_consolidate(
        &StoreStats {
            entry_count: 5,
            total_bytes: 20_000
        },
        &scope_stats,
        now,
        &policy
    ));
    assert!(!should_auto_consolidate(
        &stats,
        &ScopeConsolidationStats {
            writes_since_last_consolidation: 4,
            ..scope_stats.clone()
        },
        now,
        &policy
    ));
    assert!(!should_auto_consolidate(
        &stats,
        &ScopeConsolidationStats {
            last_consolidated_at: Some(now - 2 * 24 * 60 * 60 * 1000),
            ..scope_stats.clone()
        },
        now,
        &policy
    ));
    // 超过容量高压线（180 KiB）且满 24 小时触发
    assert!(should_auto_consolidate(
        &StoreStats {
            entry_count: 6,
            total_bytes: 190 * 1024
        },
        &ScopeConsolidationStats {
            last_consolidated_at: Some(now - 25 * 60 * 60 * 1000),
            writes_since_last_consolidation: 5,
            last_summary: None,
        },
        now,
        &policy
    ));

    // 2. 定期整理开关协议默认开，可切换
    let mut h = harness(None).await;
    assert_eq!(
        h.client
            .call("ftaiMemory.isAutoConsolidateEnabled", Value::Null)
            .await,
        Ok(json!(true))
    );
    assert_eq!(
        h.client
            .call(
                "ftaiMemory.setAutoConsolidateEnabled",
                json!({ "enabled": false })
            )
            .await,
        Ok(Value::Null)
    );
    assert_eq!(
        h.client
            .call("ftaiMemory.isAutoConsolidateEnabled", Value::Null)
            .await,
        Ok(json!(false))
    );

    // 3. 手动预览 -> 审阅应用 -> 备份与索引刷新
    let project = h.home.join("repo");
    let caller = agent("s1", Some(&project));
    h.created(&caller).await;
    for (name, title, desc, body) in [
        ("pkg-1", "Use pnpm", "Use pnpm.", "Always use pnpm."),
        (
            "pkg-2",
            "Package manager",
            "Prefer pnpm.",
            "Do not use npm.",
        ),
        (
            "old-note",
            "Old note",
            "Temporary note.",
            "Done last month.",
        ),
    ] {
        let res = h
            .call(
                "memory_write",
                json!({
                    "operation": "upsert",
                    "name": name,
                    "title": title,
                    "description": desc,
                    "memory_type": "reference",
                    "content": body,
                }),
                &caller,
                &project,
            )
            .await;
        assert!(!res.is_error, "{}", res.text());
    }

    let memory_svc = h.app.context().get(FTAI_MEMORY).unwrap();
    let model = StaticModel(
        json!({
            "upserts": [{
                "name": "package-manager",
                "title": "Package manager",
                "description": "Use pnpm instead of npm.",
                "memory_type": "reference",
                "content": "Always use pnpm; do not use npm."
            }],
            "deletes": [
                { "name": "pkg-1", "reason": "Merged into package-manager" },
                { "name": "pkg-2", "reason": "Merged into package-manager" },
                { "name": "old-note", "reason": "Expired temporary note" }
            ],
            "summary": "Merged 2 duplicate pnpm notes and removed 1 stale note."
        })
        .to_string(),
    );
    let preview = memory_svc
        .preview_consolidation_with(
            MemoryScope::Project,
            Some(project.to_str().unwrap()),
            &model,
            "mock",
            "mock-model",
            None,
        )
        .await
        .unwrap();
    assert!(preview.has_changes);
    assert_eq!(preview.upserts.len(), 1);
    assert_eq!(preview.deletes.len(), 3);

    // 若预览期间有新写入，apply 必须报 stale-preview 拒绝覆盖
    let stale_preview = memory_svc
        .preview_consolidation_with(
            MemoryScope::Project,
            Some(project.to_str().unwrap()),
            &model,
            "mock",
            "mock-model",
            None,
        )
        .await
        .unwrap();
    let applied = memory_svc
        .apply_consolidation(&preview.preview_id)
        .await
        .unwrap();
    assert_eq!(applied.created, 1);
    assert_eq!(applied.deleted, 3);

    let stale_err = memory_svc
        .apply_consolidation(&stale_preview.preview_id)
        .await
        .unwrap_err();
    assert_eq!(stale_err.code, "ftai-memory/stale-preview");

    // 备份目录已落盘，且项目索引已更新
    let backup_dir = h.home.join(".host/memory-backups");
    assert!(backup_dir.exists());
    let index_after = h.assembled("s1", &project).index.unwrap();
    assert!(index_after.contains("[Package manager](package-manager.md)"));
    assert!(!index_after.contains("pkg-1.md"));

    // 4. 后台自动整理安全熔断：净删除比例 > 40% 时中止
    let root = memory_root(&h.ftai_home, &project);
    let snap = ftai_plugin_memory::consolidate::read_snapshot(&root).unwrap();
    let wipe_plan = ftai_plugin_memory::consolidate::parse_and_validate_plan(
        &json!({
            "upserts": [],
            "deletes": [{ "name": "package-manager", "reason": "wipe" }],
            "summary": "wipe"
        })
        .to_string(),
        MemoryScope::Project,
        root.clone(),
        "test-scope".into(),
        &snap,
    )
    .unwrap();
    let guarded = apply_plan_locked(&root, &backup_dir, &wipe_plan, now, 5, Some(0.40));
    assert!(matches!(
        guarded,
        Err(ConsolidationError::SafetyLimitExceeded(_))
    ));
}
