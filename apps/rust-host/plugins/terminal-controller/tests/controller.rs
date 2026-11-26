//! 控制器：会话归属、分配的竞争、关闭与回收、shell 选择（由 0.12 的 `controller.test.ts` 与 `ftai.test.ts` 翻译），
//! 以及真实的 PTY（Unix）。0.12 按会话的 Agent 路由，这里按会话 id；与沙箱、权限模式有关的用例不适用
//! （用户终端本来就不看它们），换成「会话结束」改为显式的 `dispose_session`。

mod common;

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use common::{FakeDirectories, FakeLauncher, spin};
use ftai_plugin_terminal_controller::abort::Abort;
use ftai_plugin_terminal_controller::controller::{
    Config, TerminalController, TerminalShellConfig,
};
use ftai_plugin_terminal_controller::process::{
    ActivityState, Platform, ResolveError, ShellEnvironment, executable_extensions,
};
use ftai_plugin_terminal_controller::shells::{WindowsDirs, resolve_shell};
use ftai_plugin_terminal_controller::types::{
    TerminalCreateRequest, TerminalFrame, TerminalRetentionFrame, TerminalShell, TerminalState,
};
use ftai_remote::RemoteError;
use futures::StreamExt;

const SESSION: &str = "session";
const ID: &str = "test-terminal";

fn config() -> Config {
    Config {
        shell_candidates: ["zsh", "bash", "sh"].map(str::to_owned).to_vec(),
        shell: Some(TerminalShellConfig {
            path: "/bin/bash".into(),
            name: "bash".into(),
            args: ["--noprofile", "--norc", "-i"].map(str::to_owned).to_vec(),
        }),
        max_terminals: 2,
        max_cols: 200,
        max_rows: 100,
        scrollback: 100,
        max_buffered_bytes: 100_000,
        max_input_bytes: 1000,
        dispose_grace_ms: 100,
        ..Config::default()
    }
}

struct Fixture {
    controller: Arc<TerminalController>,
    launcher: Arc<FakeLauncher>,
    directories: Arc<FakeDirectories>,
}

fn fixture(adjust: impl FnOnce(&mut Config)) -> Fixture {
    let mut config = config();
    adjust(&mut config);
    let launcher = FakeLauncher::new();
    let directories = FakeDirectories::new("/workspace");
    Fixture {
        controller: TerminalController::new(
            config,
            launcher.clone(),
            directories.clone(),
            WindowsDirs::default(),
        ),
        launcher,
        directories,
    }
}

fn request(id: &str) -> TerminalCreateRequest {
    TerminalCreateRequest {
        shell_path: None,
        id: id.into(),
        cols: 80.0,
        rows: 24.0,
    }
}

impl Fixture {
    async fn create(
        &self,
        id: &str,
    ) -> Result<ftai_plugin_terminal_controller::types::WebTerminalInfo, RemoteError> {
        self.controller
            .create(SESSION, request(id), Abort::new())
            .await
    }

    fn spawn_create(
        &self,
        id: &str,
        cancel: Abort,
    ) -> tokio::task::JoinHandle<
        Result<ftai_plugin_terminal_controller::types::WebTerminalInfo, RemoteError>,
    > {
        let controller = self.controller.clone();
        let request = request(id);
        tokio::spawn(async move { controller.create(SESSION, request, cancel).await })
    }

    fn spawn_close(&self, id: &str) -> tokio::task::JoinHandle<Result<(), RemoteError>> {
        let controller = self.controller.clone();
        let id = id.to_owned();
        tokio::spawn(async move { controller.close(SESSION, &id).await })
    }
}

fn message(error: RemoteError) -> String {
    error.message
}

#[tokio::test]
async fn the_environment_default_shell_is_created_and_an_existing_identity_survives_a_changed_default()
 {
    let h = fixture(|config| config.shell = None);
    *h.launcher.environment.lock().unwrap() = Ok(ShellEnvironment {
        platform: Platform::Posix,
        default_shell: Some("/usr/local/bin/zsh".into()),
    });
    let environment = h.controller.environment(SESSION);
    assert_eq!(
        (
            environment.cwd.as_str(),
            environment.max_cols,
            environment.max_rows,
            environment.max_input_bytes,
            environment.scrollback
        ),
        ("/workspace", 200, 100, 1000, 100)
    );
    assert_eq!(h.launcher.environment_calls.load(Ordering::SeqCst), 0);
    let created = h.create(ID).await.unwrap();
    assert_eq!(created.shell.path, "/usr/local/bin/zsh");
    assert_eq!(
        h.launcher.spawns.lock().unwrap()[0].argv,
        vec!["/usr/local/bin/zsh", "-i"]
    );
    *h.launcher.environment.lock().unwrap() = Ok(ShellEnvironment {
        platform: Platform::Posix,
        default_shell: Some("/bin/sh".into()),
    });
    assert_eq!(h.create(ID).await.unwrap(), created);
    assert_eq!(h.launcher.environment_calls.load(Ordering::SeqCst), 1);
    assert_eq!(h.launcher.spawned(), 1);
}

#[tokio::test]
async fn a_running_terminal_is_restored_after_its_default_executable_becomes_unavailable() {
    let h = fixture(|config| config.shell = None);
    h.create(ID).await.unwrap();
    h.launcher
        .set_resolve(|_| Err(ResolveError::NotFound("default shell was removed".into())));
    assert_eq!(h.controller.environment(SESSION).cwd, "/workspace");
    let listed = h.controller.list(SESSION);
    assert_eq!(
        (listed[0].id.as_str(), listed[0].state),
        (ID, TerminalState::Running)
    );
    let mut stream = h.controller.follow(SESSION, ID, "restored").unwrap();
    assert!(matches!(
        stream.next().await.unwrap().unwrap(),
        TerminalFrame::Snapshot { .. }
    ));
    assert_eq!(h.launcher.resolved.lock().unwrap().len(), 1);
    let error = h.create("new-terminal").await.unwrap_err();
    assert!(message(error).contains("default shell was removed"));
    assert_eq!(h.launcher.spawned(), 1);
}

#[tokio::test]
async fn new_terminals_use_the_current_directory_while_earlier_ones_keep_theirs() {
    let h = fixture(|_| {});
    let first = h.create(ID).await.unwrap();
    *h.directories.current.lock().unwrap() = "/workspace/selected".into();
    *h.directories.ensure.lock().unwrap() = Ok("/workspace/selected".into());
    assert_eq!(h.controller.environment(SESSION).cwd, "/workspace/selected");
    assert_eq!(h.directories.ensured.load(Ordering::SeqCst), 1);
    assert_eq!(h.create(ID).await.unwrap(), first);
    assert_eq!(first.cwd, "/workspace");
    let second = h.create("second").await.unwrap();
    assert_eq!(second.cwd, "/workspace/selected");
    let cwds: Vec<String> = h
        .launcher
        .spawns
        .lock()
        .unwrap()
        .iter()
        .map(|spec| spec.cwd.clone())
        .collect();
    assert_eq!(cwds, vec!["/workspace", "/workspace/selected"]);
    let listed: Vec<String> = h
        .controller
        .list(SESSION)
        .into_iter()
        .map(|info| info.cwd)
        .collect();
    assert_eq!(listed, vec!["/workspace", "/workspace/selected"]);
}

#[tokio::test]
async fn new_creation_uses_the_validated_directory_while_environment_reads_stay_unvalidated() {
    let h = fixture(|_| {});
    *h.directories.current.lock().unwrap() = "/missing".into();
    *h.directories.ensure.lock().unwrap() = Ok("/workspace/recovered".into());
    assert_eq!(h.controller.environment(SESSION).cwd, "/missing");
    assert_eq!(h.directories.ensured.load(Ordering::SeqCst), 0);
    let created = h.create(ID).await.unwrap();
    assert_eq!(created.cwd, "/workspace/recovered");
    assert_eq!(
        h.launcher.spawns.lock().unwrap()[0].cwd,
        "/workspace/recovered"
    );
    *h.directories.ensure.lock().unwrap() = Err("original directory is unavailable".into());
    assert_eq!(h.controller.environment(SESSION).cwd, "/missing");
    assert_eq!(h.create(ID).await.unwrap(), created);
    assert!(
        message(h.create("unavailable").await.unwrap_err())
            .contains("original directory is unavailable")
    );
    assert_eq!(h.launcher.spawned(), 1);
}

#[tokio::test]
async fn concurrent_creates_share_one_allocation_access_is_scoped_by_session_and_a_dropped_stream_keeps_the_terminal()
 {
    let h = fixture(|_| {});
    let (first, second) = tokio::join!(h.create(ID), h.create(ID));
    assert_eq!(first.unwrap().id, second.unwrap().id);
    assert_eq!(h.launcher.spawned(), 1);
    assert_eq!(h.launcher.spawns.lock().unwrap()[0].cwd, "/workspace");
    assert!(h.controller.list("other").is_empty());
    let missing = h.controller.follow("other", ID, "writer").err().unwrap();
    assert!(missing.message.contains("no longer exists"));
    let mut stream = h.controller.follow(SESSION, ID, "writer").unwrap();
    assert!(matches!(
        stream.next().await.unwrap().unwrap(),
        TerminalFrame::Snapshot { .. }
    ));
    drop(stream);
    let process = h.launcher.process(0);
    assert_eq!(process.terminated(), 0);
    h.controller.close(SESSION, ID).await.unwrap();
    assert_eq!(process.terminated(), 1);
    assert!(h.controller.list(SESSION).is_empty());
    h.controller.close(SESSION, ID).await.unwrap();
}

#[tokio::test]
async fn closing_during_allocation_waits_for_it_and_rolls_it_back_before_publication() {
    let h = fixture(|_| {});
    let process = h.launcher.next_process();
    let (entered, release) = h.launcher.gate_spawn();
    let creating = h.spawn_create(ID, Abort::new());
    entered.await.unwrap();
    let closing = h.spawn_close(ID);
    spin().await;
    release.send(()).unwrap();
    assert!(message(creating.await.unwrap().unwrap_err()).contains("closed in this Session"));
    closing.await.unwrap().unwrap();
    assert!(h.controller.list(SESSION).is_empty());
    assert_eq!(process.terminated(), 1);
}

#[tokio::test]
async fn a_create_after_close_is_refused_even_when_that_identity_was_never_allocated() {
    let h = fixture(|_| {});
    h.controller.close(SESSION, ID).await.unwrap();
    h.controller.close(SESSION, ID).await.unwrap();
    assert!(message(h.create(ID).await.unwrap_err()).contains("closed in this Session"));
    assert_eq!(h.launcher.spawned(), 0);
    assert_eq!(h.create("next-terminal").await.unwrap().id, "next-terminal");
    assert_eq!(h.launcher.spawned(), 1);
}

#[tokio::test]
async fn a_close_during_allocation_refuses_the_original_the_duplicate_and_later_creates() {
    let h = fixture(|_| {});
    let process = h.launcher.next_process();
    let (entered, release) = h.launcher.gate_spawn();
    let creating = h.spawn_create(ID, Abort::new());
    let duplicate = h.spawn_create(ID, Abort::new());
    entered.await.unwrap();
    spin().await;
    let closing = h.spawn_close(ID);
    spin().await;
    assert!(message(h.create(ID).await.unwrap_err()).contains("closed in this Session"));
    release.send(()).unwrap();
    assert!(message(creating.await.unwrap().unwrap_err()).contains("closed in this Session"));
    assert!(message(duplicate.await.unwrap().unwrap_err()).contains("closed in this Session"));
    closing.await.unwrap().unwrap();
    assert!(message(h.create(ID).await.unwrap_err()).contains("closed in this Session"));
    assert_eq!(process.terminated(), 1);
    assert_eq!(h.launcher.spawned(), 1);
    assert!(h.controller.list(SESSION).is_empty());
}

#[tokio::test]
async fn a_failed_allocation_cleanup_is_kept_for_a_later_explicit_close() {
    let h = fixture(|_| {});
    let process = h.launcher.next_process();
    process
        .terminate_failures
        .lock()
        .unwrap()
        .push_back("cleanup failed".into());
    let cancel = Abort::new();
    let aborting = cancel.clone();
    *h.launcher.on_spawn.lock().unwrap() =
        Some(Box::new(move || aborting.abort("request disconnected")));
    let error = h
        .controller
        .create(SESSION, request(ID), cancel)
        .await
        .unwrap_err();
    assert!(
        error.message.contains("cleanup failed"),
        "{}",
        error.message
    );
    let listed = h.controller.list(SESSION);
    assert_eq!(
        (listed[0].id.as_str(), listed[0].state),
        (ID, TerminalState::Failed)
    );
    h.controller.close(SESSION, ID).await.unwrap();
    assert_eq!(process.terminated(), 2);
    assert!(h.controller.list(SESSION).is_empty());
}

#[tokio::test]
async fn a_terminal_whose_process_cleanup_fails_is_kept_so_closing_can_be_retried() {
    let h = fixture(|_| {});
    h.create(ID).await.unwrap();
    let process = h.launcher.process(0);
    process
        .terminate_failures
        .lock()
        .unwrap()
        .push_back("process still alive".into());
    assert!(message(h.controller.close(SESSION, ID).await.unwrap_err()).contains("still alive"));
    assert_eq!(h.controller.list(SESSION).len(), 1);
    assert!(message(h.create(ID).await.unwrap_err()).contains("closed in this Session"));
    h.controller.close(SESSION, ID).await.unwrap();
    assert!(h.controller.list(SESSION).is_empty());
}

#[tokio::test]
async fn invalid_dimensions_unavailable_shells_and_oversized_input_are_refused_before_execution() {
    let h = fixture(|_| {});
    let narrow = TerminalCreateRequest {
        cols: 1.0,
        ..request(ID)
    };
    assert!(
        message(
            h.controller
                .create(SESSION, narrow, Abort::new())
                .await
                .unwrap_err()
        )
        .contains("dimensions")
    );
    h.launcher
        .set_resolve(|_| Err(ResolveError::NotFound("shell unavailable".into())));
    assert!(message(h.create(ID).await.unwrap_err()).contains("unavailable"));
    assert_eq!(h.launcher.spawned(), 0);
    let oversized = h
        .controller
        .write(SESSION, ID, "writer", "x".repeat(1001))
        .await
        .unwrap_err();
    assert!(oversized.message.contains("input"));
}

#[tokio::test]
async fn pending_reservations_count_toward_the_session_limit_and_the_committed_identity_is_kept() {
    let h = fixture(|config| config.max_terminals = 1);
    let (entered, release) = h.launcher.gate_spawn();
    let creating = h.spawn_create(ID, Abort::new());
    entered.await.unwrap();
    let limited = h.create("another").await.unwrap_err();
    assert_eq!(limited.code, "terminal/limit-reached");
    assert_eq!(limited.details, Some(serde_json::json!({ "limit": 1 })));
    release.send(()).unwrap();
    let first = creating.await.unwrap().unwrap();
    assert_eq!(h.create(ID).await.unwrap(), first);
    assert_eq!(h.launcher.spawned(), 1);
}

#[tokio::test]
async fn failed_allocations_stay_reserved_until_their_cleanup_succeeds() {
    let h = fixture(|config| config.max_terminals = 1);
    let process = h.launcher.next_process();
    process
        .terminate_failures
        .lock()
        .unwrap()
        .push_back("still alive".into());
    let cancel = Abort::new();
    let aborting = cancel.clone();
    *h.launcher.on_spawn.lock().unwrap() = Some(Box::new(move || aborting.abort("lost request")));
    assert!(
        message(
            h.controller
                .create(SESSION, request(ID), cancel)
                .await
                .unwrap_err()
        )
        .contains("cleanup failed")
    );
    let listed = h.controller.list(SESSION);
    assert_eq!(
        (listed[0].state, listed[0].error.as_deref()),
        (TerminalState::Failed, Some("lost request"))
    );
    assert!(message(h.create(ID).await.unwrap_err()).contains("closed in this Session"));
    assert_eq!(
        h.create("another").await.unwrap_err().code,
        "terminal/limit-reached"
    );
    h.controller.close(SESSION, ID).await.unwrap();
    assert!(h.controller.list(SESSION).is_empty());
}

#[tokio::test]
async fn close_reclaims_an_allocation_whose_request_failed_while_close_was_waiting() {
    let h = fixture(|_| {});
    let process = h.launcher.next_process();
    let (entered, release) = h.launcher.gate_spawn();
    let cancel = Abort::new();
    let creating = h.spawn_create(ID, cancel.clone());
    entered.await.unwrap();
    let closing = h.spawn_close(ID);
    spin().await;
    cancel.abort("cancelled");
    release.send(()).unwrap();
    assert!(message(creating.await.unwrap().unwrap_err()).contains("cancelled"));
    closing.await.unwrap().unwrap();
    assert_eq!(process.terminated(), 1);
    assert!(h.controller.list(SESSION).is_empty());
}

#[tokio::test]
async fn input_resize_and_trimmed_names_go_through_the_active_attachment() {
    let h = fixture(|config| config.max_input_bytes = 6);
    h.create(ID).await.unwrap();
    let mut stream = h.controller.follow(SESSION, ID, "writer").unwrap();
    stream.next().await.unwrap().unwrap();
    h.controller
        .write(SESSION, ID, "writer", "终端".into())
        .await
        .unwrap();
    assert_eq!(*h.launcher.process(0).writes.lock().unwrap(), vec!["终端"]);
    assert!(
        message(
            h.controller
                .write(SESSION, ID, "writer", "终端!".into())
                .await
                .unwrap_err()
        )
        .contains("input exceeds")
    );
    h.controller
        .resize(SESSION, ID, "writer", 200.0, 100.0)
        .await
        .unwrap();
    assert_eq!(
        *h.launcher.process(0).resizes.lock().unwrap(),
        vec![(200, 100)]
    );
    h.controller.rename(SESSION, ID, "  server logs  ").unwrap();
    let listed = &h.controller.list(SESSION)[0];
    assert_eq!(
        (listed.title.as_str(), listed.cols, listed.rows),
        ("server logs", 200, 100)
    );
}

#[tokio::test]
async fn out_of_range_or_fractional_dimensions_are_refused_before_allocation_or_resize() {
    for (cols, rows) in [
        (1.5, 24.0),
        (201.0, 24.0),
        (80.0, 1.5),
        (80.0, 0.0),
        (80.0, 101.0),
    ] {
        let h = fixture(|_| {});
        let sized = TerminalCreateRequest {
            cols,
            rows,
            ..request(ID)
        };
        assert!(
            message(
                h.controller
                    .create(SESSION, sized, Abort::new())
                    .await
                    .unwrap_err()
            )
            .contains("dimensions")
        );
        assert!(
            message(
                h.controller
                    .resize(SESSION, ID, "writer", cols, rows)
                    .await
                    .unwrap_err()
            )
            .contains("dimensions")
        );
        assert_eq!(h.launcher.spawned(), 0);
    }
}

#[tokio::test]
async fn invalid_wire_identities_and_names_are_refused_without_changing_terminals() {
    let h = fixture(|_| {});
    let escaped = TerminalCreateRequest {
        id: "../terminal".into(),
        ..request(ID)
    };
    assert!(
        message(
            h.controller
                .create(SESSION, escaped, Abort::new())
                .await
                .unwrap_err()
        )
        .contains("Invalid terminal identity")
    );
    assert!(
        message(h.controller.follow(SESSION, ID, "").err().unwrap())
            .contains("attachment identity")
    );
    assert!(message(h.controller.rename(SESSION, ID, "  ").unwrap_err()).contains("1–120"));
    assert!(
        message(
            h.controller
                .rename(SESSION, ID, &"x".repeat(121))
                .unwrap_err()
        )
        .contains("1–120")
    );
    h.controller.close(SESSION, ID).await.unwrap();
    assert!(h.controller.list(SESSION).is_empty());
}

#[tokio::test]
async fn the_user_shell_gets_the_configured_variables_the_session_id_and_not_the_hosts_run_as_node()
{
    let h = fixture(|config| {
        config.env = [("COLORTERM", "truecolor"), ("TERM_PROGRAM", "FtAi")]
            .map(|(name, value)| (name.to_owned(), value.to_owned()))
            .into_iter()
            .collect();
    });
    h.create(ID).await.unwrap();
    let spec = h.launcher.spawns.lock().unwrap()[0].clone();
    assert_eq!(spec.argv, vec!["/bin/bash", "--noprofile", "--norc", "-i"]);
    assert_eq!(spec.grace, Duration::from_millis(100));
    assert_eq!(
        spec.env,
        vec![
            ("COLORTERM".to_owned(), Some("truecolor".to_owned())),
            ("TERM_PROGRAM".to_owned(), Some("FtAi".to_owned())),
            ("FTAI_SESSION_ID".to_owned(), Some(SESSION.to_owned())),
            ("DSH_SESSION_ID".to_owned(), Some(SESSION.to_owned())),
            ("ELECTRON_RUN_AS_NODE".to_owned(), None),
        ]
    );
}

#[tokio::test]
async fn ending_the_session_terminates_its_committed_processes_and_failed_allocations() {
    let h = fixture(|_| {});
    h.create(ID).await.unwrap();
    h.controller.dispose_session(SESSION).await.unwrap();
    assert_eq!(h.launcher.process(0).terminated(), 1);
    assert!(h.controller.list(SESSION).is_empty());

    let h = fixture(|_| {});
    let process = h.launcher.next_process();
    process
        .terminate_failures
        .lock()
        .unwrap()
        .push_back("first cleanup failed".into());
    let cancel = Abort::new();
    let aborting = cancel.clone();
    *h.launcher.on_spawn.lock().unwrap() = Some(Box::new(move || aborting.abort("disconnected")));
    assert!(
        h.controller
            .create(SESSION, request(ID), cancel)
            .await
            .is_err()
    );
    h.controller.dispose_session(SESSION).await.unwrap();
    assert_eq!(process.terminated(), 2);
    assert!(h.controller.list(SESSION).is_empty());
}

/// 宿主没有客户端连着时结束全部终端（`close_all`），之后照常能建，不像插件撤销那样拒绝新的。
#[tokio::test]
async fn closing_all_terminates_every_session_and_keeps_creating() {
    let h = fixture(|_| {});
    h.create(ID).await.unwrap();
    h.controller
        .create("other-session", request("other"), Abort::new())
        .await
        .unwrap();
    h.controller.close_all().await.unwrap();
    assert_eq!(h.launcher.process(0).terminated(), 1);
    assert_eq!(h.launcher.process(1).terminated(), 1);
    assert!(h.controller.list(SESSION).is_empty());
    assert!(h.controller.list("other-session").is_empty());
    h.create("again").await.unwrap();
    assert_eq!(h.controller.list(SESSION).len(), 1);
}

#[tokio::test]
async fn host_disposal_waits_for_a_pending_creation_and_rolls_its_process_back() {
    let h = fixture(|_| {});
    let process = h.launcher.next_process();
    let (entered, release) = h.launcher.gate_spawn();
    let creating = h.spawn_create(ID, Abort::new());
    entered.await.unwrap();
    let controller = h.controller.clone();
    let disposing = tokio::spawn(async move { controller.dispose().await });
    spin().await;
    release.send(()).unwrap();
    assert!(message(creating.await.unwrap().unwrap_err()).contains("disposed"));
    disposing.await.unwrap().unwrap();
    assert_eq!(process.terminated(), 1);
    assert!(h.controller.list(SESSION).is_empty());
    assert!(message(h.create(ID).await.unwrap_err()).contains("controller disposed"));
}

#[tokio::test]
async fn session_and_host_disposal_share_one_cleanup_while_the_process_terminates() {
    let h = fixture(|_| {});
    h.create(ID).await.unwrap();
    let process = h.launcher.process(0);
    let (stopped, gate) = tokio::sync::oneshot::channel();
    *process.terminate_gate.lock().unwrap() = Some(gate);
    let controller = h.controller.clone();
    let session = tokio::spawn(async move { controller.dispose_session(SESSION).await });
    common::eventually(|| process.terminated() == 1).await;
    let controller = h.controller.clone();
    let host = tokio::spawn(async move { controller.dispose().await });
    spin().await;
    stopped.send(()).unwrap();
    session.await.unwrap().unwrap();
    host.await.unwrap().unwrap();
    assert_eq!(process.terminated(), 1);
    assert!(h.controller.list(SESSION).is_empty());
}

#[tokio::test]
async fn a_failed_session_cleanup_is_kept_for_an_explicit_retry() {
    let h = fixture(|_| {});
    h.create(ID).await.unwrap();
    let process = h.launcher.process(0);
    process
        .terminate_failures
        .lock()
        .unwrap()
        .push_back("still alive".into());
    assert!(
        message(h.controller.dispose_session(SESSION).await.unwrap_err()).contains("still alive")
    );
    assert_eq!(h.controller.list(SESSION).len(), 1);
    h.controller.dispose_session(SESSION).await.unwrap();
    assert!(h.controller.list(SESSION).is_empty());
}

#[tokio::test]
async fn shells_are_discovered_once_per_name_with_default_arguments_and_unlisted_paths_are_refused()
{
    let h = fixture(|config| {
        config.shell_candidates = ["bash", "zsh", "missing"].map(str::to_owned).to_vec()
    });
    h.launcher.set_resolve(|path| match path {
        "missing" => Err(ResolveError::NotFound("absent".into())),
        path if path.starts_with('/') => Ok(path.to_owned()),
        path => Ok(format!("/bin/{path}")),
    });
    let shells = h.controller.shells().await.unwrap();
    assert_eq!(
        shells,
        vec![
            TerminalShell {
                path: "/bin/bash".into(),
                name: "bash".into(),
                args: ["--noprofile", "--norc", "-i"].map(str::to_owned).to_vec(),
            },
            TerminalShell {
                path: "/bin/zsh".into(),
                name: "zsh".into(),
                args: vec!["-i".into()],
            },
        ]
    );
    let unlisted = TerminalCreateRequest {
        shell_path: Some("/bin/unlisted".into()),
        ..request(ID)
    };
    assert!(
        message(
            h.controller
                .create(SESSION, unlisted, Abort::new())
                .await
                .unwrap_err()
        )
        .contains("Selected shell is not available")
    );
    assert_eq!(h.launcher.spawned(), 0);
    let zsh = TerminalCreateRequest {
        shell_path: Some("/bin/zsh".into()),
        ..request(ID)
    };
    let created = h
        .controller
        .create(SESSION, zsh, Abort::new())
        .await
        .unwrap();
    assert_eq!(created.shell.path, "/bin/zsh");
    assert_eq!(
        h.launcher.spawns.lock().unwrap()[0].argv,
        vec!["/bin/zsh", "-i"]
    );
    h.launcher
        .set_resolve(|_| Err(ResolveError::Failed("SSH disconnected".into())));
    assert!(message(h.controller.shells().await.unwrap_err()).contains("SSH disconnected"));
}

#[tokio::test]
async fn optional_shell_lookup_failures_other_than_not_found_are_reported() {
    let h = fixture(|config| config.shell_candidates = vec!["fish".into()]);
    h.launcher.set_resolve(|path| match path {
        "fish" => Err(ResolveError::Failed("lookup transport failed".into())),
        path => Ok(path.to_owned()),
    });
    assert!(message(h.controller.shells().await.unwrap_err()).contains("lookup transport failed"));
}

#[tokio::test]
async fn windows_executable_paths_are_deduplicated_regardless_of_letter_case() {
    let h = fixture(|config| {
        config.shell = Some(TerminalShellConfig {
            path: "C:\\Windows\\cmd.exe".into(),
            name: "Command Prompt".into(),
            args: Vec::new(),
        });
        config.shell_candidates = vec!["c:\\windows\\cmd.exe".into()];
    });
    let shells = h.controller.shells().await.unwrap();
    assert_eq!(shells.len(), 1);
    assert_eq!(
        (shells[0].path.as_str(), shells[0].name.as_str()),
        ("C:\\Windows\\cmd.exe", "Command Prompt")
    );
}

#[tokio::test]
async fn each_executable_name_is_listed_once_when_path_reaches_the_default_through_another_directory()
 {
    let h = fixture(|config| {
        config.shell = None;
        config.shell_candidates = vec!["zsh".into(), "bash".into()];
    });
    h.launcher.set_resolve(|path| {
        Ok(if path.starts_with('/') {
            path.to_owned()
        } else {
            format!("/usr/bin/{path}")
        })
    });
    let shells: Vec<String> = h
        .controller
        .shells()
        .await
        .unwrap()
        .into_iter()
        .map(|shell| shell.path)
        .collect();
    assert_eq!(shells, vec!["/bin/bash", "/usr/bin/zsh"]);
}

#[tokio::test]
async fn a_known_terminal_is_retained_without_the_session_and_explicit_close_fences_new_holds() {
    let h = fixture(|_| {});
    h.create(ID).await.unwrap();
    let mut held = h.controller.retain(SESSION, ID).unwrap();
    assert_eq!(
        held.next().await.unwrap().unwrap(),
        TerminalRetentionFrame::Retained
    );
    assert_eq!(h.launcher.spawned(), 1);
    assert_eq!(
        h.controller
            .retain("missing-session", ID)
            .err()
            .unwrap()
            .code,
        "terminal/unavailable"
    );
    let ended = tokio::spawn(async move { held.next().await.is_none() });
    h.controller.close(SESSION, ID).await.unwrap();
    assert!(ended.await.unwrap());
    assert_eq!(
        h.controller.retain(SESSION, ID).err().unwrap().code,
        "terminal/unavailable"
    );
    assert!(message(h.create(ID).await.unwrap_err()).contains("closed in this Session"));
}

async fn step(millis: u64) {
    spin().await;
    for _ in 0..millis {
        tokio::time::advance(Duration::from_millis(1)).await;
        spin().await;
    }
}

#[tokio::test(start_paused = true)]
async fn confirmed_idle_processes_are_reclaimed_and_their_identity_stays_closed() {
    let h = fixture(|config| {
        config.unattended_timeout_ms = 100;
        config.activity_poll_interval_ms = 10;
    });
    let process = h.launcher.next_process();
    process.set_activity(ActivityState::Busy, 0);
    h.create(ID).await.unwrap();
    step(500).await;
    assert_eq!(process.terminated(), 0);
    process.set_activity(ActivityState::Idle, 1);
    step(110).await;
    assert_eq!(process.terminated(), 1);
    assert!(h.controller.list(SESSION).is_empty());
    assert!(message(h.create(ID).await.unwrap_err()).contains("closed in this Session"));
    assert_eq!(h.launcher.spawned(), 1);
}

#[tokio::test(start_paused = true)]
async fn failed_cleanup_is_kept_reported_and_retried_until_it_releases_the_resources() {
    for allocation in [true, false] {
        let h = fixture(|config| {
            config.unattended_timeout_ms = 100;
            config.activity_poll_interval_ms = 10;
            config.cleanup_retry_ms = 20;
        });
        let process = h.launcher.next_process();
        process
            .terminate_failures
            .lock()
            .unwrap()
            .extend(["still alive".to_owned(), "still alive again".to_owned()]);
        if allocation {
            let cancel = Abort::new();
            let aborting = cancel.clone();
            *h.launcher.on_spawn.lock().unwrap() = Some(Box::new(move || {
                aborting.abort("disconnected during spawn")
            }));
            assert!(
                message(
                    h.controller
                        .create(SESSION, request(ID), cancel)
                        .await
                        .unwrap_err()
                )
                .contains("cleanup failed")
            );
        } else {
            process.set_activity(ActivityState::Idle, 1);
            h.create(ID).await.unwrap();
            step(100).await;
        }
        assert_eq!(h.controller.list(SESSION).len(), 1);
        assert_eq!(
            h.controller.retain(SESSION, ID).err().unwrap().code,
            "terminal/unavailable"
        );
        step(20).await;
        assert_eq!(process.terminated(), 2);
        assert_eq!(h.controller.list(SESSION).len(), 1);
        step(20).await;
        assert_eq!(process.terminated(), 3);
        assert!(h.controller.list(SESSION).is_empty());
    }
}

#[tokio::test]
async fn missing_and_closing_identities_are_classified_for_recovery() {
    let h = fixture(|_| {});
    assert_eq!(
        h.controller.follow(SESSION, ID, "view").err().unwrap().code,
        "terminal/unavailable"
    );
    h.create(ID).await.unwrap();
    h.launcher
        .process(0)
        .terminate_failures
        .lock()
        .unwrap()
        .push_back("cleanup pending".into());
    assert!(
        message(h.controller.close(SESSION, ID).await.unwrap_err()).contains("cleanup pending")
    );
    assert_eq!(
        h.controller.follow(SESSION, ID, "view").err().unwrap().code,
        "terminal/unavailable"
    );
    assert_eq!(h.create(ID).await.unwrap_err().code, "terminal/unavailable");
}

mod shell_resolution {
    use super::*;

    #[test]
    fn config_defaults_match_0_12_and_zero_intervals_are_rejected() {
        let parsed: Config = serde_json::from_value(serde_json::json!({})).unwrap();
        assert!(parsed.shell.is_none());
        assert_eq!(
            (
                parsed.unattended_timeout_ms,
                parsed.activity_poll_interval_ms,
                parsed.cleanup_retry_ms
            ),
            (7_200_000, 30_000, 60_000)
        );
        parsed.validate().unwrap();
        let disabled: Config =
            serde_json::from_value(serde_json::json!({ "unattendedTimeoutMs": 0 })).unwrap();
        disabled.validate().unwrap();
        for key in ["activityPollIntervalMs", "cleanupRetryMs"] {
            let zero: Config = serde_json::from_value(serde_json::json!({ key: 0 })).unwrap();
            assert!(zero.validate().is_err(), "{key}");
        }
        for value in [serde_json::json!(-1), serde_json::json!(0.5)] {
            assert!(
                serde_json::from_value::<Config>(serde_json::json!({ "cleanupRetryMs": value }))
                    .is_err()
            );
        }
        let custom: Config = serde_json::from_value(
            serde_json::json!({ "shell": { "path": "custom", "name": "Project shell" } }),
        )
        .unwrap();
        assert!(custom.shell.unwrap().args.is_empty());
        assert!(
            serde_json::from_value::<Config>(
                serde_json::json!({ "shell": { "name": "Project shell" } })
            )
            .is_err()
        );
    }

    fn launcher(platform: Platform, default_shell: Option<&str>) -> Arc<FakeLauncher> {
        let launcher = FakeLauncher::new();
        *launcher.environment.lock().unwrap() = Ok(ShellEnvironment {
            platform,
            default_shell: default_shell.map(str::to_owned),
        });
        launcher
    }

    #[tokio::test]
    async fn the_conservative_posix_fallback_is_used_only_when_the_default_is_omitted() {
        let launcher = launcher(Platform::Posix, None);
        let shell = resolve_shell(launcher.as_ref(), None, &WindowsDirs::default())
            .await
            .unwrap();
        assert_eq!(
            shell,
            TerminalShell {
                path: "/bin/sh".into(),
                name: "sh".into(),
                args: vec!["-i".into()]
            }
        );
        assert_eq!(*launcher.resolved.lock().unwrap(), vec!["/bin/sh"]);
    }

    #[tokio::test]
    async fn only_the_declared_default_is_resolved_with_its_interactive_arguments() {
        for (default_shell, name, args) in [
            ("/usr/local/bin/fish", "fish", "-i"),
            ("/usr/local/bin/pwsh", "pwsh", "-NoLogo"),
        ] {
            let launcher = launcher(Platform::Posix, Some(default_shell));
            launcher.set_resolve(|_| Ok("/resolved/shell".into()));
            let shell = resolve_shell(launcher.as_ref(), None, &WindowsDirs::default())
                .await
                .unwrap();
            assert_eq!(
                shell,
                TerminalShell {
                    path: "/resolved/shell".into(),
                    name: name.into(),
                    args: vec![args.into()]
                }
            );
            assert_eq!(launcher.environment_calls.load(Ordering::SeqCst), 1);
            assert_eq!(*launcher.resolved.lock().unwrap(), vec![default_shell]);
        }
    }

    #[tokio::test]
    async fn an_explicit_profile_skips_the_environment_and_keeps_its_name_and_arguments() {
        let launcher = launcher(Platform::Posix, None);
        launcher.set_resolve(|_| Ok("/resolved/custom".into()));
        let configured = TerminalShell {
            path: "custom".into(),
            name: "Project shell".into(),
            args: vec!["--project".into()],
        };
        let shell = resolve_shell(
            launcher.as_ref(),
            Some(&configured),
            &WindowsDirs::default(),
        )
        .await
        .unwrap();
        assert_eq!(
            shell,
            TerminalShell {
                path: "/resolved/custom".into(),
                ..configured
            }
        );
        assert_eq!(launcher.environment_calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn default_or_configured_resolution_failures_are_reported_without_fallback() {
        for failure in [
            ResolveError::NotFound("missing default".into()),
            ResolveError::Failed("transport unavailable".into()),
        ] {
            let launcher = launcher(Platform::Posix, None);
            let reported = failure.clone();
            launcher.set_resolve(move |_| Err(reported.clone()));
            assert_eq!(
                resolve_shell(launcher.as_ref(), None, &WindowsDirs::default())
                    .await
                    .unwrap_err(),
                failure
            );
            assert_eq!(launcher.resolved.lock().unwrap().len(), 1);
        }
        let launcher = launcher(Platform::Posix, None);
        launcher.set_resolve(|_| Err(ResolveError::NotFound("missing configured shell".into())));
        let configured = TerminalShell {
            path: "/missing".into(),
            name: "missing".into(),
            args: Vec::new(),
        };
        assert!(
            resolve_shell(
                launcher.as_ref(),
                Some(&configured),
                &WindowsDirs::default()
            )
            .await
            .is_err()
        );
        assert_eq!(launcher.environment_calls.load(Ordering::SeqCst), 0);
        *launcher.environment.lock().unwrap() = Err("request disconnected".into());
        assert_eq!(
            resolve_shell(launcher.as_ref(), None, &WindowsDirs::default())
                .await
                .unwrap_err(),
            ResolveError::Failed("request disconnected".into())
        );
    }
}

mod windows_default_shell {
    use super::*;

    const PWSH7: &str = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
    const WINDOWS_POWERSHELL: &str =
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

    /// 只装着 `installed` 里的可执行文件；其余按「找不到」。
    fn windows(installed: &[&str], com_spec: Option<&str>) -> Arc<FakeLauncher> {
        let launcher = FakeLauncher::new();
        *launcher.environment.lock().unwrap() = Ok(ShellEnvironment {
            platform: Platform::Windows,
            default_shell: com_spec.map(str::to_owned),
        });
        let installed: Vec<String> = installed.iter().map(|path| (*path).to_owned()).collect();
        launcher.set_resolve(move |path| {
            if installed.iter().any(|candidate| candidate == path) {
                Ok(path.to_owned())
            } else {
                Err(ResolveError::NotFound(format!("missing {path}")))
            }
        });
        launcher
    }

    #[tokio::test]
    async fn powershell_7_comes_first_by_its_fixed_install_path() {
        let launcher = windows(
            &[PWSH7, WINDOWS_POWERSHELL, "C:\\Windows\\system32\\cmd.exe"],
            None,
        );
        let shell = resolve_shell(launcher.as_ref(), None, &WindowsDirs::default())
            .await
            .unwrap();
        assert_eq!(
            shell,
            TerminalShell {
                path: PWSH7.into(),
                name: "pwsh.exe".into(),
                args: vec!["-NoLogo".into()]
            }
        );
    }

    #[tokio::test]
    async fn windows_powershell_is_next() {
        let launcher = windows(&[WINDOWS_POWERSHELL], None);
        let shell = resolve_shell(launcher.as_ref(), None, &WindowsDirs::default())
            .await
            .unwrap();
        assert_eq!(
            shell,
            TerminalShell {
                path: WINDOWS_POWERSHELL.into(),
                name: "powershell.exe".into(),
                args: vec!["-NoLogo".into()]
            }
        );
    }

    #[tokio::test]
    async fn without_powershell_the_comspec_cmd_switches_to_the_utf8_code_page() {
        let com_spec = "C:\\Windows\\system32\\cmd.exe";
        let launcher = windows(&[com_spec], Some(com_spec));
        let shell = resolve_shell(launcher.as_ref(), None, &WindowsDirs::default())
            .await
            .unwrap();
        assert_eq!(
            shell,
            TerminalShell {
                path: com_spec.into(),
                name: "cmd.exe".into(),
                args: vec!["/K".into(), "chcp 65001 > nul".into()]
            }
        );
    }

    #[tokio::test]
    async fn the_hosts_install_directories_are_used() {
        let pwsh = "D:\\Apps\\PowerShell\\7\\pwsh.exe";
        let launcher = windows(&[pwsh], None);
        let dirs = WindowsDirs {
            program_files: Some("D:\\Apps".into()),
            system_root: None,
        };
        assert_eq!(
            resolve_shell(launcher.as_ref(), None, &dirs)
                .await
                .unwrap()
                .path,
            pwsh
        );
    }

    #[tokio::test]
    async fn failures_other_than_not_found_do_not_fall_through_to_the_next_candidate() {
        let launcher = windows(&[], None);
        launcher.set_resolve(|_| Err(ResolveError::Failed("transport failed".into())));
        assert_eq!(
            resolve_shell(launcher.as_ref(), None, &WindowsDirs::default())
                .await
                .unwrap_err(),
            ResolveError::Failed("transport failed".into())
        );
    }

    #[test]
    fn names_without_an_extension_only_try_pathext() {
        // 同一目录里有给 sh 用的无扩展名 `npx` 与 `npx.cmd` 时要选中后者；带点的名字才先试原名，同 0.12 的 cross-spawn
        let pathext = ".COM;.EXE;.BAT;.CMD";
        assert_eq!(
            executable_extensions("npx", true, pathext),
            [".com", ".exe", ".bat", ".cmd"]
        );
        assert_eq!(
            executable_extensions("pwsh.exe", true, pathext),
            ["", ".com", ".exe", ".bat", ".cmd"]
        );
        assert_eq!(executable_extensions("npx", false, pathext), [""]);
    }
}

/// 真实的交互式 shell：补全、TERM、窗口尺寸，以及给 shell 的环境变量（Windows 上没有 bash，留给打包产物走查）。
#[cfg(unix)]
mod real_pty {
    use super::*;
    use ftai_plugin_terminal_controller::controller::SessionDirectories;
    use ftai_plugin_terminal_controller::process::PtyLauncher;
    use futures::FutureExt;

    struct Fixed(String);

    impl SessionDirectories for Fixed {
        fn current(&self, _session_id: &str) -> String {
            self.0.clone()
        }

        fn ensure(
            &self,
            _session_id: &str,
        ) -> futures::future::BoxFuture<'static, Result<String, RemoteError>> {
            futures::future::ready(Ok(self.0.clone())).boxed()
        }
    }

    async fn read_until(
        stream: &mut futures::stream::BoxStream<'static, Result<TerminalFrame, RemoteError>>,
        screen: &mut String,
        needle: &str,
    ) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        while !screen.contains(needle) {
            let frame = tokio::time::timeout_at(deadline, stream.next())
                .await
                .unwrap_or_else(|_| panic!("never saw {needle:?} in {screen:?}"))
                .expect("terminal stream ended")
                .unwrap();
            if let TerminalFrame::Output { data, .. } = frame {
                screen.push_str(&data);
            }
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_real_interactive_shell_completes_reports_term_and_follows_window_dimensions() {
        let cwd = tempfile::tempdir().unwrap();
        let config = Config {
            env: [("PS1", "READY> "), ("PS2", ""), ("COLORTERM", "truecolor")]
                .map(|(name, value)| (name.to_owned(), value.to_owned()))
                .into_iter()
                .collect(),
            unattended_timeout_ms: 0,
            ..config()
        };
        let controller = TerminalController::new(
            config,
            Arc::new(PtyLauncher),
            Arc::new(Fixed(cwd.path().to_string_lossy().into_owned())),
            WindowsDirs::default(),
        );
        // SAFETY: 测试进程里只有这一处在读写这个变量
        unsafe { std::env::set_var("ELECTRON_RUN_AS_NODE", "1") };
        controller
            .create(SESSION, request(ID), Abort::new())
            .await
            .unwrap();
        let mut stream = controller.follow(SESSION, ID, "writer").unwrap();
        let mut screen = String::new();
        stream.next().await.unwrap().unwrap();
        read_until(&mut stream, &mut screen, "READY>").await;
        controller
            .resize(SESSION, ID, "writer", 100.0, 30.0)
            .await
            .unwrap();
        controller
            .write(
                SESSION,
                ID,
                "writer",
                "printf 'TERM:%s\\n' \"$TERM\"; stty size\r".into(),
            )
            .await
            .unwrap();
        read_until(&mut stream, &mut screen, "TERM:xterm-256color").await;
        read_until(&mut stream, &mut screen, "30 100").await;
        controller
            .write(
                SESSION,
                ID,
                "writer",
                "printf 'RUN_AS_NODE=%s COLORTERM=%s\\n' \"${ELECTRON_RUN_AS_NODE-unset}\" \"$COLORTERM\"\r".into(),
            )
            .await
            .unwrap();
        read_until(
            &mut stream,
            &mut screen,
            "RUN_AS_NODE=unset COLORTERM=truecolor",
        )
        .await;
        // bash 的内置补全在回车前就把这条唯一的命令补全
        controller
            .write(SESSION, ID, "writer", "histor\t".into())
            .await
            .unwrap();
        read_until(&mut stream, &mut screen, "history").await;
        controller.close(SESSION, ID).await.unwrap();
        assert!(controller.list(SESSION).is_empty());
    }
}
