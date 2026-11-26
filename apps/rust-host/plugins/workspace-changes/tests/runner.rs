//! git 子进程的边界（由 0.12 的 `git.test.ts` 的 GitRunner 一组翻译）。单独一个测试进程：要改进程的环境变量。

mod common;

use std::time::Duration;

use common::{default_runner, git, temp_dir};
use ftai_plugin_workspace_changes::git::RunOptions;

#[tokio::test]
async fn ambient_indexed_git_configuration_is_ignored() {
    let (_dir, cwd) = temp_dir();
    git(&cwd, &["init", "-q", "-b", "main"]);
    // SAFETY: 这个测试进程里只有这一个用例
    unsafe {
        std::env::set_var("GIT_CONFIG_COUNT", "1");
        std::env::set_var("GIT_CONFIG_KEY_0", "core.bare");
        std::env::set_var("GIT_CONFIG_VALUE_0", "true");
    }
    let result = default_runner()
        .run(
            &["rev-parse", "--is-bare-repository"],
            &cwd,
            RunOptions::default(),
        )
        .await
        .unwrap();
    unsafe {
        std::env::remove_var("GIT_CONFIG_COUNT");
        std::env::remove_var("GIT_CONFIG_KEY_0");
        std::env::remove_var("GIT_CONFIG_VALUE_0");
    }
    assert_eq!(result.exit_code, Some(0), "{}", result.stderr);
    assert_eq!(result.stdout.trim(), "false");

    // 超时按失败报出
    let slow = common::runner(Duration::from_nanos(1), 1024);
    let error = slow
        .run(&["--version"], &cwd, RunOptions::default())
        .await
        .unwrap_err();
    assert!(error.contains("timed out"), "{error}");
    let ok = default_runner()
        .run(&["--version"], &cwd, RunOptions::default())
        .await
        .unwrap();
    assert_eq!(ok.exit_code, Some(0));
    assert!(ok.stdout.contains("git version"));
}
