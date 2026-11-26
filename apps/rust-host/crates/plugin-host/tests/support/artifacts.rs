//! 跨进程一致性测试要的外部条件：node 与插件运行时（及 conformance 插件）的构建产物。
//! 本机缺任一项时跳过并打印原因；环境变量 `CI` 存在时缺项直接 panic，
//! 否则 CI 里这些用例会因没有构建产物而静默记为通过，等于从没跑过。

use std::path::{Path, PathBuf};

/// 仓库根目录。不用 canonicalize：Windows 上它给出 `\\?\C:\...`，Node 不能从这种路径运行脚本。
pub fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(4)
        .unwrap()
        .to_path_buf()
}

/// 返回插件运行时的 `runner.js`；`extra` 是还要存在的构建产物（相对仓库根目录）。
/// 条件不满足时：CI 里 panic，本机打印 `skipped` 并返回 `None`。
pub fn runner_with(extra: &[&str]) -> Option<PathBuf> {
    let root = repo();
    let runner = root.join("packages/plugin-runtime/lib/runner.js");
    let mut missing = Vec::new();
    let node_ok = std::process::Command::new("node")
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success());
    if !node_ok {
        missing.push("node (not on PATH)".to_owned());
    }
    for path in std::iter::once(runner.clone()).chain(extra.iter().map(|p| root.join(p))) {
        if !path.is_file() {
            missing.push(path.display().to_string());
        }
    }
    if missing.is_empty() {
        return Some(runner);
    }
    let reason = format!(
        "conformance prerequisites missing: {}; run `pnpm --filter @ftai/plugin-host-api --filter @ftai/plugin-sdk --filter @ftai/plugin-sdk-internal --filter @ftai/plugin-runtime run build` and put node on PATH",
        missing.join(", ")
    );
    if std::env::var_os("CI").is_some() {
        panic!("{reason} (CI is set, so skipping is not allowed)");
    }
    eprintln!("skipped: {reason}");
    None
}
