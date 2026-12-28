//! 脚本子进程自己的约定：锁住之后做不成的事，以及 QuickJS 与 V8 有差别的地方。

use std::net::TcpListener;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use ftai_agent::registry::ToolResult;
use ftai_ext::{ToolExecutionMode, ToolSchema};
use ftai_plugin_code_mode::runtime::{RunLimits, RunRequest, RunStatus, run_script};
use ftai_plugin_code_mode::scheduler::SubCallExecutor;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

const WORKER: &str = env!("CARGO_BIN_EXE_ftai-code-worker");

/// 唯一的工具 `blob`：返回 `size` 字节的文本。
struct Blob;

impl SubCallExecutor for Blob {
    fn list_tools(&self) -> Vec<ToolSchema> {
        vec![ToolSchema {
            name: "blob".into(),
            description: "returns text".into(),
            parameters: json!({ "type": "object", "properties": {} }),
        }]
    }

    fn classify(&self, _name: &str, _arguments: &str) -> BoxFuture<'static, ToolExecutionMode> {
        futures::future::ready(ToolExecutionMode::Parallel).boxed()
    }

    fn execute(
        &self,
        _call_id: String,
        _name: String,
        arguments: String,
    ) -> BoxFuture<'static, anyhow::Result<ToolResult>> {
        async move {
            let size = serde_json::from_str::<Value>(&arguments)?["size"]
                .as_u64()
                .unwrap_or(0);
            Ok(ToolResult::ok("x".repeat(size as usize)))
        }
        .boxed()
    }
}

async fn run(code: &str) -> RunStatus {
    run_script(
        Path::new(WORKER),
        RunRequest {
            root_call_id: "call".into(),
            code: code.into(),
            args: json!({}),
        },
        RunLimits {
            timeout: Duration::from_secs(20),
            max_parallel_sub_calls: 4,
            max_sub_calls: 16,
            max_output_chars: 64_000,
            max_log_chars: 32_000,
        },
        Arc::new(Blob),
    )
    .await
    .status
}

async fn value(code: &str) -> Value {
    match run(code).await {
        RunStatus::Ok { output, .. } => serde_json::from_str(&output).unwrap(),
        RunStatus::Failed { code, message, .. } => panic!("{code}: {message}"),
    }
}

async fn failure(source: &str) -> (&'static str, String) {
    match run(source).await {
        RunStatus::Ok { output, .. } => panic!("expected a failure, got {output}"),
        RunStatus::Failed { code, message, .. } => (code, message),
    }
}

/// 锁住之后读不到用户的文件、写不了、连不上网、起不了进程；同样的尝试在没锁时都能成。
#[test]
fn a_confined_worker_cannot_reach_files_network_or_processes() {
    let dir = tempfile::tempdir().unwrap();
    let secret = dir.path().join("secret");
    std::fs::write(&secret, "secret").unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port().to_string();
    let probe = |free: &[&str]| -> Value {
        let output = Command::new(WORKER)
            .arg("--probe")
            .args([&secret, dir.path()])
            .arg(&port)
            .args(free)
            .output()
            .unwrap();
        serde_json::from_slice(&output.stdout)
            .unwrap_or_else(|_| panic!("{}", String::from_utf8_lossy(&output.stderr)))
    };
    let all = |done: bool| json!({ "read": done, "write": done, "connect": done, "spawn": done });
    assert_eq!(probe(&["--free"]), all(true));
    std::fs::remove_file(dir.path().join("probe")).unwrap();
    assert_eq!(probe(&[]), all(false));
}

/// 常用的本地化写法与 V8 的输出一致（期望值取自带完整 ICU 的 Node）。
#[tokio::test]
async fn numbers_and_dates_are_formatted_like_v8() {
    let checked = value(
        r#"
        const cn = { timeZone: 'Asia/Shanghai' };
        const d = new Date(Date.UTC(2024, 0, 2, 3, 4, 5));
        const m = new Date(Date.UTC(2024, 6, 1, 16, 30, 0));
        const cases: [unknown, string][] = [
          [(1234567.891).toLocaleString(), '1,234,567.891'],
          [(1234567.891).toLocaleString('zh-CN', { maximumFractionDigits: 2 }), '1,234,567.89'],
          [(1.005).toLocaleString('en-US', { maximumFractionDigits: 2 }), '1.01'],
          [(5).toLocaleString('en-US', { minimumFractionDigits: 2 }), '5.00'],
          [(-1234.5).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), '-1,234.50'],
          [(0.12345).toLocaleString('en-US', { style: 'percent', maximumFractionDigits: 2 }), '12.35%'],
          [(0.07).toLocaleString('en-US', { style: 'percent' }), '7%'],
          [(1e21).toLocaleString(), '1,000,000,000,000,000,000,000'],
          [(0.0000001).toLocaleString(), '0'],
          [(-Infinity).toLocaleString(), '-∞'],
          [NaN.toLocaleString(), 'NaN'],
          [(1234567).toLocaleString('en-US', { useGrouping: false }), '1234567'],
          [(12345678901234567890n).toLocaleString(), '12,345,678,901,234,567,890'],
          [d.toLocaleString('en-US', cn), '1/2/2024, 11:04:05 AM'],
          [d.toLocaleDateString('en-US', cn), '1/2/2024'],
          [d.toLocaleTimeString('en-US', cn), '11:04:05 AM'],
          [d.toLocaleString('zh-CN', cn), '2024/1/2 11:04:05'],
          [d.toLocaleString('sv-SE', cn), '2024-01-02 11:04:05'],
          [d.toLocaleDateString('en-CA', cn), '2024-01-02'],
          [d.toLocaleDateString('zh-CN', { ...cn, year: 'numeric', month: '2-digit', day: '2-digit' }), '2024/01/02'],
          [d.toLocaleDateString('en-US', { ...cn, month: 'short', day: 'numeric' }), 'Jan 2'],
          [d.toLocaleDateString('en-US', { ...cn, month: 'short', year: 'numeric' }), 'Jan 2024'],
          [d.toLocaleDateString('en-US', { ...cn, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }), 'Tuesday, January 2, 2024'],
          [d.toLocaleDateString('zh-CN', { ...cn, year: 'numeric', month: 'long', day: 'numeric' }), '2024年1月2日'],
          [d.toLocaleDateString('zh-CN', { ...cn, weekday: 'long' }), '星期二'],
          [d.toLocaleTimeString('en-US', { ...cn, hour: '2-digit', minute: '2-digit', hour12: false }), '11:04'],
          [m.toLocaleString('en-US', { timeZone: 'America/New_York' }), '7/1/2024, 12:30:00 PM'],
          [m.toLocaleString('zh-CN', { timeZone: 'UTC' }), '2024/7/1 16:30:00'],
          [new Date(NaN).toLocaleString(), 'Invalid Date'],
          // 货币写代码，同 V8 的 currencyDisplay: 'code'
          [(-1234.5).toLocaleString('en-US', { style: 'currency', currency: 'USD' }), '-USD 1,234.50'],
          [(1234.5).toLocaleString('en-US', { style: 'currency', currency: 'JPY' }), 'JPY 1,235'],
        ];
        let badZone = '';
        try { d.toLocaleString('en-US', { timeZone: 'Nowhere/X' }); } catch (e: any) { badZone = e.name; }
        return { wrong: cases.filter(([got, want]) => got !== want), badZone };
        "#,
    )
    .await;
    assert_eq!(checked, json!({ "wrong": [], "badZone": "RangeError" }));
}

/// 锁住之后仍按本机时区算日期：锁之前已经读进来了。
#[tokio::test]
async fn the_local_time_zone_survives_confinement() {
    let offset = value("return new Date(1704164645000).getTimezoneOffset();").await;
    let zone = jiff::tz::TimeZone::system();
    let expected = zone
        .to_offset(jiff::Timestamp::from_second(1_704_164_645).unwrap())
        .seconds();
    assert_eq!(offset, json!(-expected / 60));
}

/// 内存到顶是一个说得清的报错，不是进程崩溃；递归过深同理。
#[tokio::test]
async fn exhausted_memory_and_stack_are_reported() {
    for source in [
        "const all = []; for (;;) all.push(new Array(100000).fill(1));",
        // 收工具结果时到顶：先占掉大半，再收 30 MB
        "const held = 'y'.repeat(220e6); const r = await tools.blob({ size: 30e6 }); return held.length + r.text.length;",
    ] {
        let (code, message) = failure(source).await;
        assert_eq!(code, "CODE_RUNTIME_ERROR");
        assert!(message.contains("256 MB"), "{message}");
    }
    let (code, message) = failure("const f = (): number => 1 + f(); return f();").await;
    assert_eq!(code, "CODE_RUNTIME_ERROR");
    assert!(message.starts_with("RangeError"), "{message}");
}

/// 报错带着脚本自己的行号；打印错误时有错误名与说明，不只有调用位置。孤立的代理码元不会让结果整个丢掉。
#[tokio::test]
async fn errors_and_odd_text_come_back_readable() {
    let line = value(
        r#"
        try { (null as any).x; } catch (e: any) { return /exec\.ts:(\d+)/.exec(e.stack)?.[1]; }
        "#,
    )
    .await;
    assert_eq!(line, json!(2));

    let RunStatus::Ok { output, .. } = run("return 'a\\ud83d';").await else {
        panic!("the script finishes");
    };
    assert_eq!(output, "a\u{fffd}");

    let RunStatus::Ok { output, .. } = run("console.error(new TypeError('boom'));").await else {
        panic!("the script finishes");
    };
    assert!(output.contains("TypeError: boom"), "{output}");
}
