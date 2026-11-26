//! 插件接线：Agent 核心加本插件组成的宿主，按会话的三种权限档跑 `tools/pre-execute`（bash 与 pwsh）与 `sandbox/unconfined`，
//! 再经宿主协议调两个方法（照 0.12 command-rules.ts 的行为）。

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use ftai_agent::remote::EngineConfig;
use ftai_ext::{
    AgentRef, PreToolDecision, ToolExecution, ToolsPreExecute, Unconfined, UnconfinedPoint,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_remote::{REMOTE, Remote, serve_connection};
use ftai_session::{Event, Header, SessionStore, now_millis};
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

struct Harness {
    _dir: tempfile::TempDir,
    app: App,
    home: PathBuf,
    rules: PathBuf,
    to_host: mpsc::UnboundedSender<String>,
    from_host: mpsc::UnboundedReceiver<String>,
}

const RULES: &str = r#"
prefix_rule(pattern=["git", "status"])
prefix_rule(pattern=["git", "push"], decision="prompt", justification="pushes need a look")
prefix_rule(pattern=["curl"], decision="forbidden")
"#;

async fn harness() -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let home = std::fs::canonicalize(dir.path()).unwrap();
    let ftai_home = home.join(".ftai");
    let rules = ftai_home.join("rules");
    std::fs::create_dir_all(&rules).unwrap();
    std::fs::write(rules.join("default.rules"), RULES).unwrap();
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.clone(),
        agents_home: home.join("agents-home"),
        default_cwd: home.clone(),
        http: reqwest::Client::new(),
    }))
    .unwrap();
    app.register(ftai_plugin_sandbox::plugin()).unwrap();
    app.compose(&[
        ("agent", Value::Null),
        ("sandbox", json!({ "ftaiHome": ftai_home })),
    ])
    .unwrap();
    for plugin in ["agent", "sandbox"] {
        assert_eq!(
            app.settled(plugin).await.unwrap(),
            PluginStatus::Active,
            "{plugin}"
        );
    }
    let (to_host, incoming) = mpsc::unbounded_channel();
    let (outgoing, from_host) = mpsc::unbounded_channel();
    tokio::spawn(serve_connection(remote, Lines(incoming), outgoing));
    Harness {
        _dir: dir,
        app,
        home,
        rules,
        to_host,
        from_host,
    }
}

impl Harness {
    /// 建一个会话，记下预设与它的两个开关（同 0.12 新会话写的三条）。
    fn session(&self, id: &str, preset: &str) {
        let (mode, policy) = match preset {
            "read-only" => ("read-only", "ask"),
            "guardian" => ("workspace-write", "ask"),
            "danger-full-access" => ("danger-full-access", "never"),
            other => panic!("unknown preset {other}"),
        };
        let cwd = self.home.to_string_lossy().into_owned();
        let mut writer = SessionStore::new(&self.home)
            .create_writer(Header::new(id, now_millis(), Some(&cwd)))
            .unwrap();
        writer
            .append(vec![
                Event::new("permission/preset", json!({ "preset": preset })),
                Event::new("sandbox/mode", json!({ "mode": mode })),
                Event::new("approval/policy", json!({ "policy": policy })),
            ])
            .unwrap();
    }

    /// `tools/pre-execute` 的结论（内层默认放行）。
    async fn decide(&self, session: &str, name: &str, args: Value) -> PreToolDecision {
        self.decide_over(session, name, args, PreToolDecision::Allow)
            .await
    }

    /// `tools/pre-execute` 的结论，内层给 `inner`（核心对要批准的工具默认询问）。
    async fn decide_over(
        &self,
        session: &str,
        name: &str,
        args: Value,
        inner: PreToolDecision,
    ) -> PreToolDecision {
        self.app
            .context()
            .waterfall::<ToolsPreExecute, _, _>(exec(session, name, &args), move |_| {
                let inner = inner.clone();
                async move { inner }
            })
            .await
    }

    /// pwsh 的结论：核心把它注册为要批准的工具，内层默认询问。
    async fn pwsh(&self, session: &str, command: &str) -> PreToolDecision {
        self.decide_over(
            session,
            "pwsh",
            json!({ "command": command }),
            PreToolDecision::ask(None, None),
        )
        .await
    }

    /// 受限的 bash 命令会不会原样执行（内层默认不放宽）。
    async fn unconfined(&self, session: &str, command: &str) -> bool {
        self.app
            .context()
            .waterfall::<UnconfinedPoint, _, _>(
                Unconfined {
                    execution: exec(session, "bash", &json!({ "command": command })),
                    shell: "bash".into(),
                    command: command.into(),
                    mode: "workspace-write".into(),
                },
                |_| async { false },
            )
            .await
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        self.to_host
            .send(json!({ "id": 1, "method": method, "params": params }).to_string())
            .unwrap();
        let frame = tokio::time::timeout(Duration::from_secs(20), self.from_host.recv())
            .await
            .expect("remote call timed out")
            .unwrap();
        let frame: Value = serde_json::from_str(&frame).unwrap();
        match frame.get("error") {
            Some(error) => Err(error.clone()),
            None => Ok(frame["result"].clone()),
        }
    }
}

fn exec(session: &str, name: &str, args: &Value) -> ToolExecution {
    ToolExecution {
        root_call_id: None,
        token: "token".into(),
        call_id: "call".into(),
        name: name.into(),
        arguments: args.to_string(),
        agent: AgentRef {
            id: session.into(),
            cwd: None,
        },
        model: None,
    }
}

fn bash(command: &str) -> Value {
    json!({ "command": command, "description": "test" })
}

fn code(decision: &PreToolDecision) -> Option<&str> {
    match decision {
        PreToolDecision::Deny { info, .. } => info.as_ref().map(|info| info.code.as_str()),
        _ => None,
    }
}

#[tokio::test]
async fn rules_decide_by_permission_mode() {
    let harness = harness().await;
    harness.session("ask", "read-only");
    harness.session("auto", "guardian");
    harness.session("full", "danger-full-access");

    // forbidden 在所有档位都拒绝
    for session in ["ask", "auto", "full"] {
        let decision = harness
            .decide(session, "bash", bash("curl example.com"))
            .await;
        assert_eq!(code(&decision), Some("COMMAND_FORBIDDEN"), "{session}");
    }
    // prompt：能问时询问（「替我审批」由核心交审查者），完全访问问不了
    assert_eq!(
        harness.decide("ask", "bash", bash("git push")).await,
        PreToolDecision::ask(Some("pushes need a look".into()), None)
    );
    assert!(matches!(
        harness.decide("auto", "bash", bash("git push")).await,
        PreToolDecision::Ask { .. }
    ));
    assert_eq!(
        code(&harness.decide("full", "bash", bash("git push")).await),
        Some("COMMAND_APPROVAL_UNAVAILABLE")
    );
    // 危险命令只在工作区可写（替我审批）下询问
    assert!(matches!(
        harness.decide("auto", "bash", bash("rm -rf build")).await,
        PreToolDecision::Ask { .. }
    ));
    assert_eq!(
        harness.decide("ask", "bash", bash("rm -rf build")).await,
        PreToolDecision::Allow
    );
    // 调用本身申请了严格更宽的提权：交给提权的审批，不另问
    let escalated = json!({
        "command": "rm -rf build",
        "description": "test",
        "sandbox_permissions": "danger-full-access",
        "justification": "clean the build",
    });
    assert_eq!(
        harness.decide("auto", "bash", escalated).await,
        PreToolDecision::Allow
    );
    // 不是 shell 工具的不管
    assert_eq!(
        harness.decide("ask", "read", json!({ "path": "x" })).await,
        PreToolDecision::Allow
    );
}

#[tokio::test]
async fn downstream_denials_win_over_asks() {
    let harness = harness().await;
    harness.session("ask", "read-only");
    let decision = harness
        .app
        .context()
        .waterfall::<ToolsPreExecute, _, _>(exec("ask", "bash", &bash("git push")), |_| async {
            PreToolDecision::Deny {
                reason: "fenced".into(),
                info: None,
            }
        })
        .await;
    assert_eq!(
        decision,
        PreToolDecision::Deny {
            reason: "fenced".into(),
            info: None
        }
    );
}

#[tokio::test]
async fn pwsh_commands_need_approval_unless_the_rules_allow_them() {
    let harness = harness().await;
    harness.session("ask", "read-only");
    harness.session("auto", "guardian");
    harness.session("full", "danger-full-access");
    let ask = |reason: Option<&str>| PreToolDecision::ask(reason.map(str::to_owned), None);
    // 命中 allow 的不问；其余逐条批准（替我审批时由核心交审查者）
    assert_eq!(
        harness.pwsh("ask", "git status").await,
        PreToolDecision::Allow
    );
    assert_eq!(harness.pwsh("ask", "Get-ChildItem").await, ask(None));
    assert_eq!(harness.pwsh("auto", "Get-ChildItem").await, ask(None));
    // 危险命令只读下也问，带危险的说明；prompt 带规则的说明
    assert_eq!(
        harness
            .pwsh("ask", "Remove-Item build -Recurse -Force")
            .await,
        ask(Some(
            "This command may force-delete files or open a web page in another program."
        ))
    );
    assert_eq!(
        harness.pwsh("ask", "git push").await,
        ask(Some("pushes need a look"))
    );
    assert_eq!(
        code(&harness.pwsh("ask", "curl example.com").await),
        Some("COMMAND_FORBIDDEN")
    );
    // 完全访问：不判，放行核心默认的询问；prompt 问不了
    assert_eq!(
        harness
            .pwsh("full", "Remove-Item build -Recurse -Force")
            .await,
        PreToolDecision::Allow
    );
    assert_eq!(
        code(&harness.pwsh("full", "git push").await),
        Some("COMMAND_APPROVAL_UNAVAILABLE")
    );
    // pwsh 不认提权参数：带了也照常判
    assert_eq!(
        harness
            .decide_over(
                "auto",
                "pwsh",
                json!({ "command": "Get-ChildItem", "sandbox_permissions": "danger-full-access", "justification": "x" }),
                PreToolDecision::ask(None, None),
            )
            .await,
        ask(None)
    );
    // 下游的拒绝照旧优先于放行
    let fenced = PreToolDecision::Deny {
        reason: "fenced".into(),
        info: None,
    };
    assert_eq!(
        harness
            .decide_over(
                "full",
                "pwsh",
                json!({ "command": "git status" }),
                fenced.clone()
            )
            .await,
        fenced
    );
}

#[tokio::test]
async fn only_fully_allowed_commands_run_unconfined() {
    let harness = harness().await;
    harness.session("auto", "guardian");
    assert!(harness.unconfined("auto", "git status").await);
    assert!(
        harness
            .unconfined("auto", "git status && git status --short")
            .await
    );
    assert!(!harness.unconfined("auto", "git status && ls").await);
    assert!(!harness.unconfined("auto", "git status > out").await);
    assert!(!harness.unconfined("auto", "git push").await);
}

#[tokio::test]
async fn always_allow_proposals_and_writes() {
    let mut harness = harness().await;
    assert_eq!(
        harness
            .call(
                "ftaiCommandRules.allowPrefixProposal",
                json!({ "toolName": "bash", "command": "npm run build" }),
            )
            .await,
        Ok(json!(["npm", "run", "build"]))
    );
    assert_eq!(
        harness
            .call(
                "ftaiCommandRules.allowPrefixProposal",
                json!({ "toolName": "pwsh", "command": "npm run build" }),
            )
            .await,
        Ok(json!(["npm", "run", "build"]))
    );
    assert_eq!(
        harness
            .call(
                "ftaiCommandRules.allowPrefixProposal",
                json!({ "toolName": "write", "command": "npm run build" }),
            )
            .await,
        Ok(Value::Null)
    );
    let error = harness
        .call("ftaiCommandRules.allowPrefix", json!({ "prefix": ["git"] }))
        .await
        .unwrap_err();
    assert_eq!(error["code"], "ftai-command-rules/invalid-prefix");
    assert_eq!(error["details"], json!({ "prefix": ["git"] }));

    harness
        .call(
            "ftaiCommandRules.allowPrefix",
            json!({ "prefix": ["npm", "run", "build"] }),
        )
        .await
        .unwrap();
    let written = std::fs::read_to_string(harness.rules.join("default.rules")).unwrap();
    assert!(
        written.ends_with(
            "\nprefix_rule(pattern=[\"npm\", \"run\", \"build\"], decision=\"allow\")\n"
        )
    );
    // 写下的规则立即生效：不再给候选，命令原样执行
    assert_eq!(
        harness
            .call(
                "ftaiCommandRules.allowPrefixProposal",
                json!({ "toolName": "bash", "command": "npm run build" }),
            )
            .await,
        Ok(Value::Null)
    );
    harness.session("auto", "guardian");
    assert!(harness.unconfined("auto", "npm run build --watch").await);
}
