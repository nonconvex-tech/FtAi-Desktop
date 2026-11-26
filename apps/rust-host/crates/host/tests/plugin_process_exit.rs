//! 宿主退出时插件进程的收尾：起真实的宿主，测试扮演主进程，插件进程换成一段脚本。核对退出路径上确实先发 `exit`、等它答复，
//! 插件进程挂住时宿主照样在上限之内退出，不拖慢应用退出。

mod common;

use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use common::Lifecycle;
use serde_json::Value;

/// 读到 stdout 上的 `ready`，连上生命周期通道。
fn connect(child: &mut Child) -> Lifecycle {
    let stdout = child.stdout.take().unwrap();
    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        let event: Value = serde_json::from_str(&line).unwrap();
        if event["type"] == "ready" {
            return Lifecycle::connect(event["url"].as_str().unwrap());
        }
    }
    panic!("the host closed stdout before it was ready");
}

/// 插件进程：`activate` 照常答复，`exit` 由 `on_exit` 处理。stdin 结束时也记下来，看得出宿主有没有发过 `exit`。
fn runner(on_exit: &str) -> String {
    format!(
        r#"
const {{ appendFileSync }} = require('node:fs')
const {{ join }} = require('node:path')
const marks = join(__dirname, 'marks')
require('node:readline').createInterface({{ input: process.stdin }}).on('line', (line) => {{
  const {{ id, method }} = JSON.parse(line)
  if (method === 'activate') process.stdout.write(JSON.stringify({{ id, result: {{ failed: [] }} }}) + '\n')
  if (method === 'exit') {{
    appendFileSync(marks, 'exit\n')
    {on_exit}
  }}
}})
"#
    )
}

/// 起宿主、等到插件进程激活之后要求退出，返回宿主退出花的时间与插件进程记下的事。
fn run_host(dir: &Path, on_exit: &str) -> (Duration, String) {
    let runtime = dir.join("runtime");
    std::fs::create_dir_all(runtime.join("lib")).unwrap();
    // 包里的 `"type": "module"` 不在这里：脚本按 CommonJS 跑
    std::fs::write(runtime.join("lib/runner.js"), runner(on_exit)).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_ftai-rust-host"))
        .arg("--standalone")
        .current_dir(dir)
        .env("FTAI_HOST_HOME", dir.join("host"))
        .env("FTAI_HOME", dir.join("ftai"))
        .env("FTAI_DEV_FILE_CREDENTIALS", "1")
        .env("FTAI_PLUGIN_RUNTIME", &runtime)
        .env("FTAI_NODE_EXECUTABLE", "node")
        .env_remove("FTAI_IMPORTER")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut lifecycle = connect(&mut child);
    // 随应用分发的插件都解析不到（运行时目录是空的），插件进程也会起来；给它时间答复 `activate`
    std::thread::sleep(Duration::from_secs(2));
    lifecycle.shutdown();
    let asked = Instant::now();
    child.wait().unwrap();
    let elapsed = asked.elapsed();
    let marks = std::fs::read_to_string(runtime.join("lib/marks")).unwrap_or_default();
    (elapsed, marks)
}

fn has_node() -> bool {
    Command::new("node")
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success())
}

#[test]
fn shutdown_asks_the_plugin_process_to_wind_down_and_waits_for_its_answer() {
    if !has_node() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    // 收尾要点时间：宿主要等答复，不是发完就杀
    let (elapsed, marks) = run_host(
        dir.path(),
        r#"setTimeout(() => {
      appendFileSync(marks, 'wound down\n')
      process.stdout.write(JSON.stringify({ id, result: null }) + '\n')
    }, 300)"#,
    );
    assert_eq!(marks, "exit\nwound down\n");
    assert!(elapsed >= Duration::from_millis(300), "{elapsed:?}");
}

#[test]
fn a_plugin_process_that_never_answers_does_not_hold_up_shutdown_past_the_limit() {
    if !has_node() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let (elapsed, marks) = run_host(dir.path(), "");
    assert_eq!(marks, "exit\n");
    assert!(elapsed >= Duration::from_millis(2900), "{elapsed:?}");
    assert!(elapsed < Duration::from_secs(5), "{elapsed:?}");
}

/// 用户的应用里（主进程）有插件没加载起来、插件调了 `ctx.appExit`：宿主只记日志，不往生命周期通道发东西，也不退出。
/// 返回通道上收到的帧。
fn main_process_messages(dir: &Path) -> Vec<Value> {
    let runtime = dir.join("runtime");
    std::fs::create_dir_all(runtime.join("lib")).unwrap();
    std::fs::write(
        runtime.join("lib/runner.js"),
        r#"
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line)
  if (method === 'activate') {
    process.stdout.write(JSON.stringify({ id, result: { failed: [{ name: 'bad', code: 'load_failed', message: 'nope' }] } }) + '\n')
    process.stdout.write(JSON.stringify({ method: 'app.exit', params: { code: 7 } }) + '\n')
    require('node:fs').writeFileSync(require('node:path').join(__dirname, 'activated'), '')
  }
  if (method === 'app.ready') require('node:fs').writeFileSync(require('node:path').join(__dirname, 'ready'), '')
  if (method === 'exit') process.stdout.write(JSON.stringify({ id, result: null }) + '\n')
})
"#,
    )
    .unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_ftai-rust-host"))
        .arg("--standalone")
        .current_dir(dir)
        .env("FTAI_HOST_HOME", dir.join("host"))
        .env("FTAI_HOME", dir.join("ftai"))
        .env("FTAI_DEV_FILE_CREDENTIALS", "1")
        .env("FTAI_PLUGIN_RUNTIME", &runtime)
        .env("FTAI_NODE_EXECUTABLE", "node")
        .env_remove("FTAI_IMPORTER")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut lifecycle = connect(&mut child);
    let mut events = Vec::new();
    // 等插件进程答复了激活，再留一点时间让宿主处理
    let deadline = Instant::now() + Duration::from_secs(60);
    while !runtime.join("lib/activated").exists() {
        assert!(
            Instant::now() < deadline,
            "the plugin process never activated"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    while let Some(event) = lifecycle.next(Duration::from_secs(1)) {
        events.push(event);
    }
    lifecycle.shutdown();
    child.wait().unwrap();
    events
}

#[test]
fn the_app_main_process_ignores_app_exit_and_one_failed_plugin() {
    if !has_node() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let events = main_process_messages(dir.path());
    assert!(events.is_empty(), "{events:?}");
    // 用户的应用里一个插件失败不影响别的插件
    assert!(dir.path().join("runtime/lib/ready").exists());
}
