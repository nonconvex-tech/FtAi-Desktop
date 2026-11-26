//! 命令与后台任务（crate::shell、crate::jobs）：直接经工具注册表执行 bash 与 job 工具（不经审批），核对给模型的文本、
//! tool/result 的 `meta`，以及前台、到时转后台、后台、停下、超出上限时退回前台的流程。这些用例的会话是完全访问，命令不进
//! 沙箱；沙箱里的命令另有用例（只在 macOS 上跑，Linux 的 bwrap 在容器里实测）。

#![cfg(unix)]

use std::path::Path;
use std::sync::Arc;

use ftai_agent::engine::Engine;
use ftai_agent::registry::ToolResult;
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{AGENTS_API, AgentRef, ApiError, Caller, ResumeAgent, ToolErrorInfo, ToolExecution};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_remote::{REMOTE, Remote};
use ftai_session::{Event, Header, SessionStore, now_millis};
use serde_json::{Value, json};

struct Host {
    _app: App,
    engine: Arc<Engine>,
    cwd: std::path::PathBuf,
    session: String,
}

/// 完全访问的会话 s1：命令不进沙箱。
async fn host(home: &Path, workspace: &Path) -> Host {
    let mut writer = SessionStore::new(home)
        .create_writer(Header::new(
            "s1",
            now_millis(),
            Some(&workspace.to_string_lossy()),
        ))
        .unwrap();
    writer
        .append(vec![
            Event::new(
                "permission/preset",
                json!({ "preset": "danger-full-access" }),
            ),
            Event::new("sandbox/mode", json!({ "mode": "danger-full-access" })),
            Event::new("approval/policy", json!({ "policy": "never" })),
        ])
        .unwrap();
    drop(writer);
    let host = engine_host(home, workspace).await;
    host.engine.session("s1").unwrap().unwrap();
    host
}

/// 默认预设（可写工作区）的会话 s1：命令在沙箱里跑。
async fn sandboxed_host(home: &Path, workspace: &Path) -> Host {
    let host = engine_host(home, workspace).await;
    host.engine
        .create("s1", Some(&workspace.to_string_lossy()))
        .await
        .unwrap();
    host
}

async fn engine_host(home: &Path, workspace: &Path) -> Host {
    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    let config = EngineConfig {
        data_home: home.to_path_buf(),
        agents_home: home.join("agents"),
        default_cwd: workspace.to_path_buf(),
        http: ftai_llm::http_client().unwrap(),
    };
    app.register(ftai_agent::remote::plugin(config)).unwrap();
    app.register(ftai_agent::jobs::plugin()).unwrap();
    app.register(ftai_agent::jobs::tools::plugin()).unwrap();
    app.register(ftai_agent::shell::plugin()).unwrap();
    let names = ["agent", "jobs", "tool-jobs", "tool-bash"];
    app.compose(&names.map(|name| (name, Value::Null))).unwrap();
    for name in names {
        assert_eq!(app.settled(name).await.unwrap(), PluginStatus::Active);
    }
    let engine = app.context().get(ENGINE).unwrap();
    Host {
        _app: app,
        engine,
        cwd: workspace.to_path_buf(),
        session: "s1".into(),
    }
}

impl Host {
    async fn call(&self, name: &str, arguments: Value) -> ToolResult {
        let tool = self
            .engine
            .registry()
            .view(&self.session)
            .into_iter()
            .find(|tool| tool.schema.name == name)
            .unwrap();
        let exec = ToolExecution {
            root_call_id: None,
            token: format!("{}-{name}", self.session),
            call_id: format!("call-{name}"),
            name: name.to_owned(),
            arguments: arguments.to_string(),
            agent: AgentRef {
                id: self.session.clone(),
                cwd: Some(self.cwd.to_string_lossy().into_owned()),
            },
            model: None,
        };
        tool.executor.execute(exec, self.cwd.clone()).await
    }

    async fn bash(&self, command: &str, extra: Value) -> ToolResult {
        let mut arguments = json!({ "description": "Run it", "command": command });
        arguments
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        self.call("bash", arguments).await
    }
}

/// 插件给会话的环境变量（`agents.create`、`resume` 的 `env`）：模型跑的命令带上，子 agent 的会话同它所在的会话；盖得掉
/// shell 的覆盖，盖不掉宿主的 `FTAI_*`；插件放手之后撤掉。名字不对的整个拒绝。
#[tokio::test]
async fn commands_carry_the_env_a_plugin_gave_the_session() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    // 子 agent 的会话 c1：父会话是 s1，同样是完全访问
    let mut header = Header::new(
        "c1",
        now_millis(),
        Some(&workspace.path().to_string_lossy()),
    );
    header.parent_session = Some("s1".into());
    let mut writer = SessionStore::new(home.path())
        .create_writer(header)
        .unwrap();
    writer
        .append(vec![
            Event::new(
                "permission/preset",
                json!({ "preset": "danger-full-access" }),
            ),
            Event::new("sandbox/mode", json!({ "mode": "danger-full-access" })),
            Event::new("approval/policy", json!({ "policy": "never" })),
        ])
        .unwrap();
    drop(writer);
    let mut host = host(home.path(), workspace.path()).await;
    let agents = host._app.context().get(AGENTS_API).unwrap();
    let caller = Caller {
        plugin: Some("probe".to_owned()),
        first_party: false,
        app: None,
        capabilities: ftai_ext::Capabilities::ALL,
    };
    let resume = |env: Value| ResumeAgent {
        resume_session_id: "s1".to_owned(),
        env: Some(serde_json::from_value(env).unwrap()),
        ..ResumeAgent::default()
    };

    let refused = agents
        .resume(&caller, resume(json!({ "A=B": "x" })))
        .await
        .unwrap_err();
    assert_eq!(
        refused.downcast::<ApiError>().unwrap().code,
        "invalid_params"
    );

    agents
        .resume(
            &caller,
            resume(
                json!({ "OD_PROBE": "probe-value", "PAGER": "less", "FTAI_SESSION_ID": "spoofed" }),
            ),
        )
        .await
        .unwrap();
    let probe = "echo \"$OD_PROBE $PAGER $FTAI_SESSION_ID\"";
    assert_eq!(
        host.bash(probe, json!({})).await.text(),
        "probe-value less s1\n"
    );

    host.engine.session("c1").unwrap().unwrap();
    host.session = "c1".into();
    assert_eq!(
        host.bash(probe, json!({})).await.text(),
        "probe-value less c1\n"
    );

    agents.dispose(&caller, "s1".to_owned()).await.unwrap();
    host.session = "s1".into();
    assert_eq!(host.bash(probe, json!({})).await.text(), " cat s1\n");
}

/// 结果文本里的任务 id（`bash-N`，按本进程里的计数）。
fn job_id(text: &str, before: &str) -> String {
    let start = text.find(before).unwrap() + before.len();
    text[start..]
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '-'))
        .next()
        .unwrap()
        .to_owned()
}

#[tokio::test]
async fn foreground_commands_render_output_and_leave_no_job() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    std::fs::create_dir(workspace.path().join("sub")).unwrap();
    let host = host(home.path(), workspace.path()).await;

    let failed = host.bash("echo out; echo err >&2; exit 3", json!({})).await;
    assert_eq!(failed.text(), "out\n[stderr]\nerr\n[exit code: 3]");
    assert!(!failed.is_error);
    assert_eq!(
        failed.meta,
        Some(json!({ "cwd": workspace.path().to_string_lossy() }))
    );
    // 前台等到结束的，任务记录随之移除
    assert_eq!(
        host.call("job_list", json!({})).await.text(),
        "(no background jobs)"
    );

    // 相对的 workdir 拼在会话目录后面（pwd 给的是真实路径：继承来的 PWD 不是这个目录）；环境里有会话的 FTAI_* 变量与
    // 固定的几项，没有 0.12 的旧名 DSH_*。sort 的顺序随语言环境变，固定下来
    let env = host
        .bash(
            "pwd; env | grep -E '^(FTAI_(HOST_HOME|PROFILE|PROFILE_DIR|SESSION_ID|SHELL)|DSH_[A-Z_]*)=' | LC_ALL=C sort; echo \"$NO_COLOR $TERM $PAGER $GIT_PAGER\"",
            json!({ "workdir": "sub" }),
        )
        .await;
    let sub = format!("{}/sub", workspace.path().to_string_lossy());
    let real_sub = std::fs::canonicalize(&sub).unwrap();
    let real_sub = real_sub.to_string_lossy();
    let home_dir = home.path().to_string_lossy();
    assert_eq!(
        env.text(),
        format!(
            "{real_sub}\nFTAI_HOST_HOME={home_dir}\nFTAI_PROFILE=ftai\nFTAI_PROFILE_DIR={home_dir}/profiles/ftai\nFTAI_SESSION_ID=s1\nFTAI_SHELL=1\n1 dumb cat cat\n"
        )
    );
    assert_eq!(env.meta, Some(json!({ "cwd": sub })));

    // 很长的输出只留尾部，完整的存进文件
    let long = host
        .bash("head -c 100000 /dev/zero | tr '\\0' a", json!({}))
        .await;
    let text = long.text();
    let (tail, notice) = text.rsplit_once('\n').unwrap();
    assert_eq!(tail.len(), 64_000);
    let path = notice
        .strip_prefix("[output truncated; full output: ")
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap();
    assert_eq!(std::fs::read(path).unwrap().len(), 100_000);

    let signal = host.bash("kill -TERM $$", json!({})).await;
    assert_eq!(signal.text(), "(no output)\n[killed by signal: SIGTERM]");
    let missing = host
        .bash("true", json!({ "workdir": "/nonexistent/dir" }))
        .await;
    assert_eq!(
        missing.text(),
        "Error: working directory does not exist: /nonexistent/dir"
    );
    assert!(missing.is_error);
}

#[tokio::test]
async fn slow_commands_move_to_the_background_and_stay_readable() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let host = host(home.path(), workspace.path()).await;

    // 过了时限还在跑：给出到那时的输出与任务 id，命令接着跑
    let promoted = host
        .bash(
            "echo first; sleep 0.6; echo second",
            json!({ "timeoutMs": 300 }),
        )
        .await;
    let id = job_id(&promoted.text(), "moved to background job ");
    assert_eq!(
        promoted.text(),
        format!(
            "first\n[still running after 300ms; moved to background job {id}]\nThe command keeps running in the background. You will be notified when it finishes; read newer output with job_output, stop it with job_kill."
        )
    );
    assert_eq!(
        host.call("job_list", json!({})).await.text(),
        format!("{id} [bash] running — echo first; sleep 0.6; echo second")
    );
    // 等它结束：只给上次读到之后的
    let output = host
        .call("job_output", json!({ "job_id": id, "wait": true }))
        .await;
    assert_eq!(output.text(), "second\n[status: completed, exit code: 0]");
    let again = host.call("job_output", json!({ "job_id": id })).await;
    assert_eq!(
        again.text(),
        "(no new output)\n[status: completed, exit code: 0]"
    );
    let finished = host.call("job_kill", json!({ "job_id": id })).await;
    assert_eq!(
        finished.text(),
        format!("job {id} had already finished [status: completed, exit code: 0]")
    );

    // 后台跑：立即给 id；停下后状态带信号与原因
    let started = host
        .bash("echo begun; sleep 30", json!({ "run_in_background": true }))
        .await;
    let id = job_id(&started.text(), "started background job ");
    assert_eq!(started.text(), format!("started background job {id}"));
    assert_eq!(
        started.meta,
        Some(json!({ "cwd": workspace.path().to_string_lossy() }))
    );
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    let killed = host
        .call("job_kill", json!({ "job_id": id, "reason": "not needed" }))
        .await;
    assert_eq!(killed.text(), format!("requested cancellation of job {id}"));
    let output = host
        .call("job_output", json!({ "job_id": id, "wait": true }))
        .await;
    assert_eq!(
        output.text(),
        "begun\n[status: killed, signal: SIGTERM; not needed]"
    );
}

#[tokio::test]
async fn the_per_session_limit_falls_back_to_a_foreground_kill() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let host = host(home.path(), workspace.path()).await;
    let mut ids = Vec::new();
    for _ in 0..10 {
        let started = host
            .bash("sleep 30", json!({ "run_in_background": true }))
            .await;
        ids.push(job_id(&started.text(), "started background job "));
    }
    let refused = host
        .bash("sleep 30", json!({ "run_in_background": true }))
        .await;
    assert_eq!(
        refused.text(),
        "Error: background job limit reached for this owner (limit: 10); use job_kill to stop an unneeded job, wait for it to finish, then retry"
    );
    // 前台的登记不了：只在前台跑，到时限就停下
    let foreground = host.bash("sleep 5", json!({ "timeoutMs": 200 })).await;
    assert_eq!(
        foreground.text(),
        "(no output)\n[timed out after 200ms]\n[killed by signal: SIGTERM]"
    );
    for id in ids {
        host.call("job_kill", json!({ "job_id": id })).await;
    }
}

#[tokio::test]
async fn invalid_arguments_and_unknown_jobs_fail_plainly() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let host = host(home.path(), workspace.path()).await;
    let cases = [
        (
            host.bash("  ", json!({})).await,
            "Error: invalid command: expected a non-empty string",
        ),
        (
            host.call("bash", json!({ "description": " ", "command": "true" }))
                .await,
            "Error: invalid description: expected a non-empty string",
        ),
        (
            host.bash("true", json!({ "timeoutMs": 0 })).await,
            "Error: invalid timeoutMs: expected a positive number, got 0",
        ),
        (
            host.call("job_output", json!({ "job_id": "bash-999" }))
                .await,
            "Error: unknown job bash-999",
        ),
        (
            host.call("job_kill", json!({ "job_id": "" })).await,
            "Error: invalid job_id: expected a non-empty string, got \"\"",
        ),
    ];
    for (result, text) in cases {
        assert_eq!(result.text(), text);
        assert_eq!(result.error, None);
    }
    let started = host
        .bash("sleep 30", json!({ "run_in_background": true }))
        .await;
    let id = job_id(&started.text(), "started background job ");
    let wait = host
        .call(
            "job_output",
            json!({ "job_id": id, "wait": true, "timeout_ms": -1 }),
        )
        .await;
    assert_eq!(
        wait.text(),
        "Error: invalid wait timeout: expected a positive number of milliseconds, got -1"
    );
    host.call("job_kill", json!({ "job_id": id })).await;
    let missing = host.call("bash", json!({ "command": "true" })).await;
    assert_eq!(
        missing.error,
        Some(ToolErrorInfo::new("ToolArgsError", "INVALID_ARGS"))
    );
}

/// 可写工作区下命令在 Seatbelt 里跑：工作区里能写，保护目录与网络被拒，结果末尾标明并提示可以申请；申请完全访问时没有
/// 界面应答，按 0.12 的原文报没有应答方、不执行。
#[cfg(target_os = "macos")]
#[tokio::test]
async fn workspace_write_commands_run_in_seatbelt() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let host = sandboxed_host(home.path(), workspace.path()).await;
    let hint = "[sandbox: escalation available — retry this exact command once with sandbox_permissions (the narrowest wider mode that suffices) + justification; the retry runs only after approval under this session's approval mode]";

    let wrote = host.bash("echo hi > a.txt && cat a.txt", json!({})).await;
    assert_eq!(wrote.text(), "hi\n");
    let protected = host.bash("mkdir .git", json!({})).await;
    assert!(
        protected.text().ends_with(&format!(
            "Operation not permitted\n[sandbox: operation denied under workspace-write mode]\n{hint}\n[exit code: 1]"
        )),
        "{}",
        protected.text()
    );
    assert!(!workspace.path().join(".git").exists());
    let network = host.bash("exec 3<>/dev/tcp/127.0.0.1/9", json!({})).await;
    assert!(
        network
            .text()
            .contains("[sandbox: operation denied under workspace-write mode]"),
        "{}",
        network.text()
    );
    let escalated = host
        .bash(
            "true",
            json!({ "sandbox_permissions": "danger-full-access", "justification": "needs it" }),
        )
        .await;
    assert_eq!(
        escalated.text(),
        "Error: approval.request() outside an open turn: the approval/asked + approval/decided audit pair must be turn-enclosed (a bare event between turns is crash-tail garbage on reload). Ask from inside the turn that needs the decision."
    );
    let unpaired = host
        .bash(
            "true",
            json!({ "sandbox_permissions": "danger-full-access" }),
        )
        .await;
    assert_eq!(
        unpaired.text(),
        "Error: invalid escalation: sandbox_permissions requires a justification"
    );
    // 申请的就是当前模式：不校验理由，照常在沙箱里跑
    let same = host
        .bash(
            "echo same",
            json!({ "sandbox_permissions": "workspace-write" }),
        )
        .await;
    assert_eq!(same.text(), "same\n");
    // `sandbox/unconfined` 放行的命令原样执行（sandbox 插件的命令规则：每一段都命中 allow）
    host._app
        .context()
        .child("rules")
        .on_waterfall::<ftai_ext::UnconfinedPoint, _, _>(
            |input: ftai_ext::Unconfined, next| async move {
                if input.command == "mkdir .git"
                    && input.shell == "bash"
                    && input.mode == "workspace-write"
                {
                    true
                } else {
                    next.run(input).await
                }
            },
        );
    let unconfined = host.bash("mkdir .git", json!({})).await;
    assert_eq!(unconfined.text(), "(no output)");
    assert!(workspace.path().join(".git").is_dir());
    let still = host.bash("mkdir .agents", json!({})).await;
    assert!(
        still
            .text()
            .contains("[sandbox: operation denied under workspace-write mode]")
    );
}
