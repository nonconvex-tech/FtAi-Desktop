//! 控制器：会话归属、分配的竞争、关闭与回收、shell 选择（由 0.12 的 `controller.test.ts` 与 `ftai.test.ts` 翻译）。
//! 0.12 按会话的 Agent 路由，这里按会话 id；与沙箱、权限模式有关的用例不适用
//! （用户终端本来就不看它们），换成「会话结束」改为显式的 `dispose_session`。

mod common;

use std::sync::Arc;

use common::{FakeDirectories, FakeLauncher};
use ftai_plugin_terminal_controller::abort::Abort;
use ftai_plugin_terminal_controller::controller::{
    Config, TerminalController, TerminalShellConfig,
};
use ftai_plugin_terminal_controller::process::{
    Platform, ResolveError, ShellEnvironment, executable_extensions,
};
use ftai_plugin_terminal_controller::shells::{WindowsDirs, resolve_shell};
use ftai_plugin_terminal_controller::types::{TerminalCreateRequest, TerminalShell};
use ftai_remote::RemoteError;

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
}

fn fixture(adjust: impl FnOnce(&mut Config)) -> Fixture {
    let mut config = config();
    adjust(&mut config);
    let launcher = FakeLauncher::new();
    Fixture {
        controller: TerminalController::new(
            config,
            launcher.clone(),
            FakeDirectories::new("/workspace"),
            WindowsDirs::default(),
        ),
        launcher,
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
}

fn message(error: RemoteError) -> String {
    error.message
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

/// 会话终端清理卡住（进程迟迟不结束）时，同一会话仍要能建新终端：
/// 已 dispose 的 owner 不能一直占着会话，否则 create 永远被拒（线上「终端坏了」）。
#[tokio::test]
async fn a_stuck_session_cleanup_does_not_block_new_terminals() {
    let h = fixture(|_| {});
    h.create(ID).await.unwrap();
    let stuck = h.launcher.process(0);
    let (release, gate) = tokio::sync::oneshot::channel();
    *stuck.terminate_gate.lock().unwrap() = Some(gate);
    let controller = h.controller.clone();
    let disposing = tokio::spawn(async move { controller.dispose_session(SESSION).await });
    common::eventually(|| stuck.terminated() == 1).await;
    // owner 已 abort、清理还卡在 terminate：新终端照常建，而不是一直 cancelled
    h.create("again").await.unwrap();
    assert_eq!(h.controller.list(SESSION).len(), 1);
    release.send(()).unwrap();
    disposing.await.unwrap().unwrap();
}

/// 进程结束后输出流一直不关（个别平台上读取端不再推进）：清理要兜底收尾，
/// 不能把会话 owner 永远留在「已 dispose」状态。
#[tokio::test(start_paused = true)]
async fn a_drain_that_never_finishes_still_disposes_the_session() {
    let h = fixture(|_| {});
    h.create(ID).await.unwrap();
    let process = h.launcher.process(0);
    // 结束时不关输出流，模拟读取端卡住
    *process.on_terminate.lock().unwrap() = Some(Box::new(|_| {}));
    h.controller.dispose_session(SESSION).await.unwrap();
    assert!(h.controller.list(SESSION).is_empty());
    h.create("again").await.unwrap();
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

/// 分配进程期间并发触发会话 dispose：仍清理刚起的进程，且返回 `terminal/unavailable`
/// （而不是 `cancelled`），让客户端按缺失终端自动重启；而请求自身取消仍返回 `cancelled`。
#[tokio::test]
async fn disposing_during_allocation_reports_unavailable_for_client_recovery() {
    let h = fixture(|_| {});
    let (entered, release) = h.launcher.gate_spawn();
    let creating = h.spawn_create(ID, Abort::new());
    entered.await.unwrap();
    let mut disposing = Box::pin(h.controller.dispose_session(SESSION));
    // 首次 poll 即同步执行 dispose_owner 并 abort owner.lifetime，随后等待 pending 结束
    assert!(futures::poll!(&mut disposing).is_pending());
    release.send(()).unwrap();
    let error = creating.await.unwrap().unwrap_err();
    assert_eq!(error.code, "terminal/unavailable");
    disposing.await.unwrap();
    assert_eq!(h.launcher.process(0).terminated(), 1);
    h.create("again").await.unwrap();

    // 对照：请求自身取消仍返回 cancelled
    let cancel = Abort::new();
    let (entered, release) = h.launcher.gate_spawn();
    let cancelled_create = h.spawn_create("cancel-me", cancel.clone());
    entered.await.unwrap();
    cancel.abort("request cancelled");
    release.send(()).unwrap();
    assert_eq!(
        cancelled_create.await.unwrap().unwrap_err().code,
        "cancelled"
    );
}

/// 会话 dispose 失败留下旧终端时，显式 `close` 仍要作用于旧 owner 并真正结束进程。
#[tokio::test]
async fn closing_a_terminal_after_failed_session_dispose_still_terminates_it() {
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
    h.controller.close(SESSION, ID).await.unwrap();
    assert_eq!(process.terminated(), 2);
    assert!(h.controller.list(SESSION).is_empty());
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
