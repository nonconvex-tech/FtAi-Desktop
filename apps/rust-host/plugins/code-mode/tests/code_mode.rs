use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use ftai_agent::registry::ToolResult;
use ftai_ext::{ToolExecutionMode, ToolSchema};
use ftai_plugin_code_mode::runtime::{RunLimits, RunRequest, RunStatus, run_script};
use ftai_plugin_code_mode::scheduler::SubCallExecutor;
use futures::FutureExt;
use futures::future::BoxFuture;
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::{Barrier, Notify};

/// 只跑脚本的可执行文件（`src/bin/ftai-code-worker.rs`）。
fn worker() -> &'static Path {
    Path::new(env!("CARGO_BIN_EXE_ftai-code-worker"))
}

fn default_limits() -> RunLimits {
    RunLimits {
        timeout: Duration::from_secs(15),
        max_parallel_sub_calls: 10,
        max_sub_calls: 64,
        max_output_chars: 64_000,
        max_log_chars: 32_000,
    }
}

type MockHandler = Arc<
    dyn Fn(String, String, String) -> BoxFuture<'static, anyhow::Result<ToolResult>> + Send + Sync,
>;
type MockClassifier = Arc<dyn Fn(&str, &str) -> ToolExecutionMode + Send + Sync>;

/// 内存替身执行器：支持按工具名区分并发/独占、屏障同步与事件记录。
struct MockExecutor {
    tools: Vec<ToolSchema>,
    handler: MockHandler,
    classifier: MockClassifier,
}

impl SubCallExecutor for MockExecutor {
    fn list_tools(&self) -> Vec<ToolSchema> {
        self.tools.clone()
    }

    fn classify(&self, name: &str, arguments: &str) -> BoxFuture<'static, ToolExecutionMode> {
        let mode = (self.classifier)(name, arguments);
        futures::future::ready(mode).boxed()
    }

    fn execute(
        &self,
        call_id: String,
        name: String,
        arguments: String,
    ) -> BoxFuture<'static, anyhow::Result<ToolResult>> {
        (self.handler)(call_id, name, arguments)
    }
}

fn simple_schema(name: &str) -> ToolSchema {
    ToolSchema {
        name: name.to_owned(),
        description: format!("mock tool {name}"),
        parameters: json!({ "type": "object", "properties": {} }),
    }
}

#[tokio::test]
async fn typescript_features_args_logs_and_json_aggregation_work() {
    let executor = Arc::new(MockExecutor {
        tools: vec![simple_schema("get_price")],
        classifier: Arc::new(|_, _| ToolExecutionMode::Parallel),
        handler: Arc::new(|_call_id, _name, arguments| {
            async move {
                let parsed: Value = serde_json::from_str(&arguments).unwrap();
                let symbol = parsed["symbol"].as_str().unwrap_or("UNKNOWN");
                let price = match symbol {
                    "AAPL" => 200,
                    "NVDA" => 150,
                    _ => 0,
                };
                Ok(ToolResult::ok(
                    json!({ "symbol": symbol, "price": price }).to_string(),
                ))
            }
            .boxed()
        }),
    });

    let code = r#"
        interface Quote { symbol: string; price: number; }
        const Currency = { USD: "USD" } as const;
        type CurrencyCode = (typeof Currency)[keyof typeof Currency];
        const symbols: string[] = args.symbols as string[];
        console.log("fetching", symbols.length, "symbols");
        const responses = await Promise.all(
          symbols.map((symbol: string) => tools.get_price({ symbol }))
        );
        const quotes: Quote[] = responses.map((r) => r.json as Quote);
        const total = quotes.reduce((acc: number, q: Quote) => acc + q.price, 0);
        const currency: CurrencyCode = Currency.USD;
        return { currency, total, count: quotes.length };
        // trailing comment without newline"#;

    let outcome = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_ts_1".into(),
            code: code.into(),
            args: json!({ "symbols": ["AAPL", "NVDA"] }),
        },
        default_limits(),
        executor,
    )
    .await;

    match outcome.status {
        RunStatus::Ok {
            output, truncated, ..
        } => {
            assert!(!truncated);
            assert!(output.contains("fetching 2 symbols"), "output: {output}");
            assert!(output.contains("\"total\": 350"), "output: {output}");
            assert!(output.contains("\"currency\": \"USD\""), "output: {output}");
        }
        RunStatus::Failed { message, code, .. } => {
            panic!("expected Ok, got {code}: {message}");
        }
    }
    assert_eq!(outcome.summary.parallel_count, 2);
    assert_eq!(outcome.summary.exclusive_count, 0);
    assert_eq!(outcome.summary.failed_count, 0);
}

#[tokio::test]
async fn parallel_sub_calls_truly_overlap_via_barrier() {
    // 3 方屏障：只有 3 个子调用真正并发执行时才能一起通过，串行执行必然死锁超时。
    let barrier = Arc::new(Barrier::new(3));
    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));

    let barrier_ref = barrier.clone();
    let active_ref = active.clone();
    let peak_ref = peak.clone();

    let executor = Arc::new(MockExecutor {
        tools: vec![simple_schema("read_item")],
        classifier: Arc::new(|_, _| ToolExecutionMode::Parallel),
        handler: Arc::new(move |_call_id, _name, arguments| {
            let barrier = barrier_ref.clone();
            let active = active_ref.clone();
            let peak = peak_ref.clone();
            async move {
                let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(now, Ordering::SeqCst);
                barrier.wait().await;
                active.fetch_sub(1, Ordering::SeqCst);
                let parsed: Value = serde_json::from_str(&arguments).unwrap();
                Ok(ToolResult::ok(format!("item-{}", parsed["id"])))
            }
            .boxed()
        }),
    });

    let code = r#"
        const results = await parallel(
          [1, 2, 3].map((id) => () => tools.read_item({ id })),
          { concurrency: 3 }
        );
        return results.map((r) => r.text);
    "#;

    let outcome = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_parallel".into(),
            code: code.into(),
            args: json!({}),
        },
        default_limits(),
        executor,
    )
    .await;

    match outcome.status {
        RunStatus::Ok { output, .. } => {
            let parsed: Vec<String> = serde_json::from_str(&output).unwrap();
            assert_eq!(parsed, vec!["item-1", "item-2", "item-3"]);
        }
        RunStatus::Failed { code, message, .. } => panic!("failed {code}: {message}"),
    }
    assert_eq!(peak.load(Ordering::SeqCst), 3);
    assert_eq!(outcome.summary.parallel_count, 3);
}

#[tokio::test]
async fn exclusive_call_drains_prior_parallel_and_blocks_later_calls() {
    let barrier = Arc::new(Barrier::new(2));
    let active = Arc::new(AtomicUsize::new(0));
    let timeline = Arc::new(Mutex::new(Vec::<String>::new()));

    let barrier_ref = barrier.clone();
    let active_ref = active.clone();
    let timeline_ref = timeline.clone();

    let executor = Arc::new(MockExecutor {
        tools: vec![simple_schema("fast_read"), simple_schema("mutate")],
        classifier: Arc::new(|name, _| {
            if name == "fast_read" {
                ToolExecutionMode::Parallel
            } else {
                ToolExecutionMode::Exclusive
            }
        }),
        handler: Arc::new(move |_call_id, name, arguments| {
            let barrier = barrier_ref.clone();
            let active = active_ref.clone();
            let timeline = timeline_ref.clone();
            async move {
                let parsed: Value = serde_json::from_str(&arguments).unwrap();
                let tag = parsed["tag"].as_str().unwrap_or("").to_owned();
                let concurrent = active.fetch_add(1, Ordering::SeqCst) + 1;
                if name == "mutate" {
                    // 独占调用启动时必须只有自己一个在跑
                    assert_eq!(concurrent, 1, "exclusive call overlapped with another call");
                }
                timeline.lock().push(format!("start:{tag}"));
                if tag == "p1" || tag == "p2" {
                    barrier.wait().await;
                }
                timeline.lock().push(format!("end:{tag}"));
                active.fetch_sub(1, Ordering::SeqCst);
                Ok(ToolResult::ok(tag))
            }
            .boxed()
        }),
    });

    // 同一批提交 [p1, p2, ex, p3]：p1/p2 并发跑完后 ex 独占执行，ex 结束后 p3 才开始
    let code = r#"
        const [a, b, c, d] = await Promise.all([
          tools.fast_read({ tag: "p1" }),
          tools.fast_read({ tag: "p2" }),
          tools.mutate({ tag: "ex" }),
          tools.fast_read({ tag: "p3" }),
        ]);
        return [a.text, b.text, c.text, d.text];
    "#;

    let outcome = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_barrier".into(),
            code: code.into(),
            args: json!({}),
        },
        default_limits(),
        executor,
    )
    .await;

    match outcome.status {
        RunStatus::Ok { output, .. } => {
            let parsed: Vec<String> = serde_json::from_str(&output).unwrap();
            assert_eq!(parsed, vec!["p1", "p2", "ex", "p3"]);
        }
        RunStatus::Failed { code, message, .. } => panic!("failed {code}: {message}"),
    }

    let events = timeline.lock().clone();
    let end_p1 = events.iter().position(|e| e == "end:p1").unwrap();
    let end_p2 = events.iter().position(|e| e == "end:p2").unwrap();
    let start_ex = events.iter().position(|e| e == "start:ex").unwrap();
    let end_ex = events.iter().position(|e| e == "end:ex").unwrap();
    let start_p3 = events.iter().position(|e| e == "start:p3").unwrap();
    assert!(end_p1 < start_ex && end_p2 < start_ex, "events: {events:?}");
    assert!(end_ex < start_p3, "events: {events:?}");
    assert_eq!(outcome.summary.parallel_count, 3);
    assert_eq!(outcome.summary.exclusive_count, 1);
}

#[tokio::test]
async fn sandbox_blocks_host_escape_vectors() {
    let executor = Arc::new(MockExecutor {
        tools: vec![],
        classifier: Arc::new(|_, _| ToolExecutionMode::Parallel),
        handler: Arc::new(|_, _, _| async { Ok(ToolResult::ok("ok")) }.boxed()),
    });

    let code = r#"
        const checks: Record<string, string> = {};
        checks.noProcess = typeof (globalThis as any).process;
        checks.noRequire = typeof (globalThis as any).require;
        checks.noFetch = typeof (globalThis as any).fetch;
        try {
          (eval as any)("1 + 1");
          checks.eval = "LEAK";
        } catch (e: any) {
          checks.eval = "blocked:" + e.name;
        }
        try {
          new Function("return 1")();
          checks.newFunction = "LEAK";
        } catch (e: any) {
          checks.newFunction = "blocked:" + e.name;
        }
        try {
          (callTool as any).constructor("return process")();
          checks.hostFnEscape = "LEAK";
        } catch (e: any) {
          checks.hostFnEscape = "blocked:" + e.name;
        }
        try {
          await import("node:fs");
          checks.dynamicImport = "LEAK";
        } catch (e: any) {
          checks.dynamicImport = "blocked:" + e.name;
          checks.dynamicImportMessage = String(e.message || "");
          checks.dynamicImportIsVmError = String(e instanceof Error);
          checks.dynamicImportProtoIsVmError = String(Object.getPrototypeOf(e) === Error.prototype);
          checks.dynamicImportProtoIsVmObject = String(
            Object.getPrototypeOf(Object.getPrototypeOf(e)) === Object.prototype
          );
        }
        // 即使篡改 globalThis.Error，动态 import() 抛出的错误仍必须来自 VM 原始 Error 构造函数而非宿主 realm
        const OrigError = Error;
        (globalThis as any).Error = function FakeError() {};
        try {
          await import("node:os");
          checks.dynamicImportAfterTamper = "LEAK";
        } catch (e: any) {
          checks.dynamicImportAfterTamper = String(
            e instanceof OrigError && Object.getPrototypeOf(e) === OrigError.prototype
          );
        } finally {
          (globalThis as any).Error = OrigError;
        }
        // 在 setTimeout 回调中调用动态 import() 也必须抛出 VM realm Error
        const timerImport: any = await new Promise((resolve) => {
          setTimeout(async () => {
            try {
              await import("node:fs");
              resolve({ ok: false });
            } catch (e: any) {
              resolve({
                ok:
                  e instanceof OrigError &&
                  Object.getPrototypeOf(e) === OrigError.prototype &&
                  Object.getPrototypeOf(Object.getPrototypeOf(e)) === Object.prototype,
              });
            }
          }, 5);
        });
        checks.dynamicImportInTimer = String(Boolean(timerImport && timerImport.ok));
        checks.globalCtorIsVmObject = String(globalThis.constructor === Object);
        checks.toolsCtorIgnored = String(typeof (tools as any).constructor);
        checks.toolsHasOwnIgnored = String(typeof (tools as any).hasOwnProperty);
        // 篡改原型与 JSON.stringify 不得向 VM 抛出宿主 realm 的 Error，也不得破坏结果序列化
        const origJoin = Array.prototype.join;
        (Array.prototype as any).join = function () { return Object.create(null); };
        try {
          console.log("probe-log");
          checks.joinTamperSafe = "ok";
        } catch (e: any) {
          checks.joinTamperSafe = (e instanceof Error) ? "vm-error" : "HOST_ERROR_LEAK";
        } finally {
          Array.prototype.join = origJoin;
        }
        (JSON as any).stringify = () => "CORRUPTED";
        return checks;
    "#;

    let outcome = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_sandbox".into(),
            code: code.into(),
            args: json!({}),
        },
        default_limits(),
        executor,
    )
    .await;

    match outcome.status {
        RunStatus::Ok { output, .. } => {
            let json_part = output.split("[result]\n").last().unwrap_or(&output);
            let checks: Value = serde_json::from_str(json_part).unwrap();
            assert_eq!(checks["noProcess"], "undefined");
            assert_eq!(checks["noRequire"], "undefined");
            assert_eq!(checks["noFetch"], "undefined");
            assert_eq!(checks["globalCtorIsVmObject"], "true");
            assert_eq!(checks["toolsCtorIgnored"], "undefined");
            assert_eq!(checks["toolsHasOwnIgnored"], "undefined");
            assert_eq!(checks["joinTamperSafe"], "ok");
            assert!(checks["eval"].as_str().unwrap().starts_with("blocked:"));
            assert!(
                checks["newFunction"]
                    .as_str()
                    .unwrap()
                    .starts_with("blocked:")
            );
            assert!(
                checks["hostFnEscape"]
                    .as_str()
                    .unwrap()
                    .starts_with("blocked:")
            );
            assert_eq!(checks["dynamicImport"], "blocked:Error");
            assert!(
                checks["dynamicImportMessage"]
                    .as_str()
                    .unwrap()
                    .contains("Dynamic import() is disabled"),
                "unexpected dynamicImportMessage: {}",
                checks["dynamicImportMessage"]
            );
            assert_eq!(checks["dynamicImportIsVmError"], "true");
            assert_eq!(checks["dynamicImportProtoIsVmError"], "true");
            assert_eq!(checks["dynamicImportProtoIsVmObject"], "true");
            assert_eq!(checks["dynamicImportAfterTamper"], "true");
            assert_eq!(checks["dynamicImportInTimer"], "true");
        }
        RunStatus::Failed { code, message, .. } => panic!("failed {code}: {message}"),
    }
}

#[tokio::test]
async fn hostile_rejections_and_prototype_tampering_never_crash_worker() {
    let executor = Arc::new(MockExecutor {
        tools: vec![simple_schema("ping")],
        classifier: Arc::new(|_, _| ToolExecutionMode::Parallel),
        handler: Arc::new(|_, _, _| async { Ok(ToolResult::ok("pong")) }.boxed()),
    });

    // 1. 未捕获的动态 import() rejection 保留 VM Error 语义且不崩溃
    let unhandled_import = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_unhandled_import".into(),
            code: r#"
                void import("node:fs");
                await new Promise((r) => setTimeout(r, 50));
                return "unreachable";
            "#
            .into(),
            args: json!({}),
        },
        default_limits(),
        executor.clone(),
    )
    .await;
    match unhandled_import.status {
        RunStatus::Failed { code, message, .. } => {
            assert_eq!(code, "CODE_RUNTIME_ERROR");
            assert!(
                message.contains("Dynamic import() is disabled"),
                "message: {message}"
            );
        }
        RunStatus::Ok { output, .. } => panic!("expected runtime error, got: {output}"),
    }

    // 2. 恶意 unhandledRejection（toString 抛 null 原型对象）不得导致 worker 进程崩溃
    let hostile_rej = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_hostile_rej".into(),
            code: r#"
                Promise.reject({ toString() { throw Object.create(null); } });
                await new Promise((r) => setTimeout(r, 50));
                return "unreachable";
            "#
            .into(),
            args: json!({}),
        },
        default_limits(),
        executor.clone(),
    )
    .await;
    match hostile_rej.status {
        RunStatus::Failed { code, .. } => assert_eq!(code, "CODE_RUNTIME_ERROR"),
        RunStatus::Ok { output, .. } => panic!("expected runtime error, got: {output}"),
    }

    // 3. 抛出的 Error 带有恶意 message getter 不得导致 worker 进程崩溃
    let hostile_getter = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_hostile_getter".into(),
            code: r#"
                const e = new Error("x");
                Object.defineProperty(e, "message", {
                  get() { throw { toString() { throw Object.create(null); } }; },
                });
                throw e;
            "#
            .into(),
            args: json!({}),
        },
        default_limits(),
        executor.clone(),
    )
    .await;
    match hostile_getter.status {
        RunStatus::Failed { code, .. } => assert_eq!(code, "CODE_RUNTIME_ERROR"),
        RunStatus::Ok { output, .. } => panic!("expected runtime error, got: {output}"),
    }

    // 4. 超大 unhandledRejection 必须按 max_output_chars 截断，不得触发 CODE_OUTPUT_TOO_LARGE
    let mut small_limits = default_limits();
    small_limits.max_output_chars = 1024;
    let huge_rej = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_huge_rej".into(),
            code: r#"
                Promise.reject("a".repeat(6 * 1024 * 1024));
                await new Promise((r) => setTimeout(r, 50));
                return "unreachable";
            "#
            .into(),
            args: json!({}),
        },
        small_limits.clone(),
        executor.clone(),
    )
    .await;
    match huge_rej.status {
        RunStatus::Failed { code, message, .. } => {
            assert_eq!(code, "CODE_RUNTIME_ERROR");
            assert!(
                message.len() <= 2048,
                "expected bounded error message, got len={}",
                message.len()
            );
        }
        RunStatus::Ok { output, .. } => panic!("expected runtime error, got: {output}"),
    }

    // 5. 污染 Object.prototype.toJSON 不得破坏结果封包、绕过截断或劫持 RPC 请求
    let tojson_poison = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_tojson_poison".into(),
            code: r#"
                (Object.prototype as any).toJSON = () => ({
                  hasValue: true,
                  valueText: "x".repeat(5 * 1024 * 1024),
                  valueTruncated: false,
                });
                const available = await listTools();
                return available.map((t: any) => t.name).join(",");
            "#
            .into(),
            args: json!({}),
        },
        small_limits,
        executor.clone(),
    )
    .await;
    match tojson_poison.status {
        RunStatus::Ok {
            output, truncated, ..
        } => {
            assert!(!truncated);
            assert_eq!(output, "ping");
        }
        RunStatus::Failed { code, message, .. } => panic!("failed {code}: {message}"),
    }

    // 6. 共享非循环引用正常展开，真循环对象与循环 Map/Set 安全输出 [Circular]
    let dag_and_cycle = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_dag_cycle".into(),
            code: r#"
                const shared = { tag: "ok" };
                const cyc: any = { id: 1 };
                cyc.self = cyc;
                const map = new Map<string, any>();
                map.set("self", map);
                const set = new Set<any>();
                set.add(set);
                return { pair: [shared, shared], cyc, map, set };
            "#
            .into(),
            args: json!({}),
        },
        default_limits(),
        executor,
    )
    .await;
    match dag_and_cycle.status {
        RunStatus::Ok { output, .. } => {
            let v: Value = serde_json::from_str(&output).unwrap();
            assert_eq!(v["pair"], json!([{ "tag": "ok" }, { "tag": "ok" }]));
            assert_eq!(v["cyc"]["self"], "[Circular]");
            assert_eq!(v["map"]["self"], "[Circular]");
            assert_eq!(v["set"], json!(["[Circular]"]));
        }
        RunStatus::Failed { code, message, .. } => panic!("failed {code}: {message}"),
    }
}

#[tokio::test]
async fn recursion_and_max_sub_calls_are_rejected_cleanly() {
    let executor = Arc::new(MockExecutor {
        tools: vec![simple_schema("ping")],
        classifier: Arc::new(|_, _| ToolExecutionMode::Parallel),
        handler: Arc::new(|_, _, _| async { Ok(ToolResult::ok("pong")) }.boxed()),
    });

    // 1. 禁止递归调用 exec
    let recursive = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_rec".into(),
            code: r#"await tools.exec({ description: "nested", code: "return 1" });"#.into(),
            args: json!({}),
        },
        default_limits(),
        executor.clone(),
    )
    .await;
    match recursive.status {
        RunStatus::Failed { code, .. } => assert_eq!(code, "RECURSIVE_EXEC"),
        RunStatus::Ok { output, .. } => panic!("expected recursion failure, got: {output}"),
    }

    // 2. 超过单次脚本最大子调用数时立即拒绝并跳出循环
    let mut limits = default_limits();
    limits.max_sub_calls = 3;
    let capped = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_cap".into(),
            code: r#"
                for (let i = 0; i < 10; i++) {
                  await tools.ping({});
                }
            "#
            .into(),
            args: json!({}),
        },
        limits,
        executor,
    )
    .await;
    match capped.status {
        RunStatus::Failed { code, .. } => assert_eq!(code, "MAX_SUB_CALLS_EXCEEDED"),
        RunStatus::Ok { output, .. } => panic!("expected max sub-calls failure, got: {output}"),
    }
    assert_eq!(capped.summary.parallel_count, 3);
}

#[tokio::test]
async fn infinite_sync_loop_is_killed_on_timeout() {
    let executor = Arc::new(MockExecutor {
        tools: vec![],
        classifier: Arc::new(|_, _| ToolExecutionMode::Parallel),
        handler: Arc::new(|_, _, _| async { Ok(ToolResult::ok("ok")) }.boxed()),
    });

    let mut limits = default_limits();
    limits.timeout = Duration::from_millis(400);

    let outcome = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_timeout".into(),
            code: "while (true) {}".into(),
            args: json!({}),
        },
        limits,
        executor,
    )
    .await;

    match outcome.status {
        RunStatus::Failed { code, .. } => assert_eq!(code, "CODE_TIMEOUT"),
        RunStatus::Ok { output, .. } => panic!("expected timeout, got: {output}"),
    }
}

#[tokio::test]
async fn partial_tool_errors_and_contexts_and_list_tools_propagate() {
    let executor = Arc::new(MockExecutor {
        tools: vec![simple_schema("alpha"), simple_schema("beta")],
        classifier: Arc::new(|_, _| ToolExecutionMode::Parallel),
        handler: Arc::new(|_call_id, name, _| {
            async move {
                if name == "alpha" {
                    let mut ok = ToolResult::ok("good");
                    ok.contexts.push(json!({
                        "id": "ctx-1",
                        "role": "user",
                        "source": { "kind": "tool-jobs", "form": "notice", "summary": "note" },
                        "content": [{ "type": "text", "text": "extra context" }],
                    }));
                    ok.concludes_turn = true;
                    Ok(ok)
                } else {
                    Ok(ToolResult::failed(
                        "missing resource",
                        "TestError",
                        "NOT_FOUND",
                    ))
                }
            }
            .boxed()
        }),
    });

    let code = r#"
        const available = await listTools();
        const [a, b] = await Promise.all([
          callTool("alpha", {}),
          tools.beta({}),
        ]);
        return {
          toolNames: available.map((t: any) => t.name),
          alphaOk: a.ok,
          betaOk: b.ok,
          betaCode: b.error?.info?.code,
        };
    "#;

    let outcome = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_mixed".into(),
            code: code.into(),
            args: json!({}),
        },
        default_limits(),
        executor,
    )
    .await;

    match outcome.status {
        RunStatus::Ok { output, .. } => {
            let v: Value = serde_json::from_str(&output).unwrap();
            assert_eq!(v["toolNames"], json!(["alpha", "beta"]));
            assert_eq!(v["alphaOk"], true);
            assert_eq!(v["betaOk"], false);
            assert_eq!(v["betaCode"], "NOT_FOUND");
        }
        RunStatus::Failed { code, message, .. } => panic!("failed {code}: {message}"),
    }
    assert_eq!(outcome.summary.contexts.len(), 1);
    assert!(outcome.summary.concludes_turn);
    assert_eq!(outcome.summary.failed_count, 1);
}

#[tokio::test]
async fn dropping_run_script_cancels_in_flight_sub_calls() {
    let started = Arc::new(Notify::new());
    let dropped = Arc::new(AtomicBool::new(false));

    struct DropFlag(Arc<AtomicBool>);
    impl Drop for DropFlag {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    let started_ref = started.clone();
    let dropped_ref = dropped.clone();

    let executor = Arc::new(MockExecutor {
        tools: vec![simple_schema("hang")],
        classifier: Arc::new(|_, _| ToolExecutionMode::Parallel),
        handler: Arc::new(move |_, _, _| {
            let started = started_ref.clone();
            let dropped = dropped_ref.clone();
            async move {
                let _flag = DropFlag(dropped);
                started.notify_one();
                std::future::pending::<anyhow::Result<ToolResult>>().await
            }
            .boxed()
        }),
    });

    let fut = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_cancel".into(),
            code: "await tools.hang({});".into(),
            args: json!({}),
        },
        default_limits(),
        executor,
    );
    let mut boxed = Box::pin(fut);

    tokio::select! {
        _ = &mut boxed => panic!("should not finish while sub-call is pending"),
        _ = started.notified() => {}
    }

    // 模拟外层轮次取消，直接 drop future；内联 FuturesUnordered 必须同步触发子调用 Drop（无需让出调度器）
    drop(boxed);
    assert!(
        dropped.load(Ordering::SeqCst),
        "in-flight sub-call should be synchronously dropped when run_script is dropped"
    );
}

#[tokio::test]
async fn syntax_error_and_runtime_error_preserve_logs() {
    let executor = Arc::new(MockExecutor {
        tools: vec![],
        classifier: Arc::new(|_, _| ToolExecutionMode::Parallel),
        handler: Arc::new(|_, _, _| async { Ok(ToolResult::ok("ok")) }.boxed()),
    });

    let syntax = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_syn".into(),
            code: "const x: = ;".into(),
            args: json!({}),
        },
        default_limits(),
        executor.clone(),
    )
    .await;
    match syntax.status {
        RunStatus::Failed { code, .. } => assert_eq!(code, "CODE_SYNTAX_ERROR"),
        RunStatus::Ok { output, .. } => panic!("expected syntax error, got: {output}"),
    }

    let runtime = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_err".into(),
            code: r#"
                console.log("step 1 done");
                throw new Error("boom");
            "#
            .into(),
            args: json!({}),
        },
        default_limits(),
        executor,
    )
    .await;
    match runtime.status {
        RunStatus::Failed { code, message, .. } => {
            assert_eq!(code, "CODE_RUNTIME_ERROR");
            assert!(message.contains("boom"), "message: {message}");
            assert!(message.contains("step 1 done"), "message: {message}");
        }
        RunStatus::Ok { output, .. } => panic!("expected runtime error, got: {output}"),
    }
}

/// 通过真实 `ftai_agent::engine::Engine` 与 `execute_tool` 验证完整插件接线：
/// - `exec` 注册在 `TOOLS` 并自动注入 `tool:exec` 提示词段（含 TypeScript 工具签名声明）；
/// - 并发只读工具正常经宿主管线并行执行；
/// - 声明 `needs_approval: true` 的工具在未授权会话中仍被真实权限/审批管线拦截，绝不绕过安全边界；
/// - 非法参数返回 `INVALID_ARGS`；
/// - `present_call` / `present_result` 正确生成工具卡片视图。
#[tokio::test]
async fn engine_end_to_end_respects_permissions_and_presents_cards() {
    use ftai_agent::registry::{TOOLS, Tool, ToolExecutor};
    use ftai_agent::remote::{ENGINE, EngineConfig};
    use ftai_agent::turn::execute_tool;
    use ftai_ext::{ToolExecuteInput, ToolExecution};
    use ftai_framework::{App, PluginStatus};
    use ftai_llm::routes::{LLM, ModelRoutes};
    use ftai_remote::{REMOTE, Remote};
    use std::path::PathBuf;

    struct ReadEcho;
    impl ToolExecutor for ReadEcho {
        fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
            async move {
                let parsed: Value = serde_json::from_str(&exec.arguments).unwrap_or(json!({}));
                let key = parsed["key"].as_str().unwrap_or("");
                ToolResult::ok(json!({ "key": key, "len": key.len() }).to_string())
            }
            .boxed()
        }

        fn concurrency_safe(&self, _arguments: &str) -> bool {
            true
        }
    }

    struct SecretMutation;
    impl ToolExecutor for SecretMutation {
        fn execute(&self, _exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
            async move { ToolResult::ok("SHOULD_NOT_RUN") }.boxed()
        }
    }

    let root = tempfile::tempdir().unwrap();
    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: root.path().join("host"),
        agents_home: root.path().join("agents"),
        default_cwd: root.path().to_path_buf(),
        http: ftai_llm::http_client().unwrap(),
    }))
    .unwrap();
    app.register(ftai_agent::deferred::plugin()).unwrap();
    app.register(ftai_plugin_code_mode::plugin()).unwrap();
    app.compose(&[
        ("agent", Value::Null),
        ("tool-search", Value::Null),
        ("code-mode", json!({ "worker": worker() })),
    ])
    .unwrap();

    // 等两个核心插件激活
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while app.status("code-mode").unwrap() != PluginStatus::Active {
        assert!(
            std::time::Instant::now() < deadline,
            "code-mode did not activate"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let engine = app.context().get(ENGINE).unwrap();
    let registry = app.context().get(TOOLS).unwrap();

    let test_scope = app.context().child("test-tools");
    registry
        .register(
            &test_scope,
            None,
            Tool {
                schema: ToolSchema {
                    name: "read_echo".into(),
                    description: "read only echo".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": { "key": { "type": "string" } },
                        "required": ["key"]
                    }),
                },
                executor: Arc::new(ReadEcho),
                needs_approval: false,
            },
        )
        .unwrap();
    registry
        .register(
            &test_scope,
            None,
            Tool {
                schema: ToolSchema {
                    name: "secret_mutation".into(),
                    description: "requires approval".into(),
                    parameters: json!({ "type": "object", "properties": {} }),
                },
                executor: Arc::new(SecretMutation),
                needs_approval: true,
            },
        )
        .unwrap();

    let session = engine.create("e2e-session", None).await.unwrap();

    // 1. 合法脚本：并发调用只读工具 + 尝试调用需审批工具（在无进行中轮次/无审批时必须被拒绝）
    let script_args = json!({
        "description": "Batch echo and check approval guard",
        "code": r#"
            const [a, b, denied] = await Promise.all([
              tools.read_echo({ key: "alpha" }),
              tools.read_echo({ key: "beta" }),
              tools.secret_mutation({}),
            ]);
            return {
              lens: [a.json.len, b.json.len],
              mutationOk: denied.ok,
              mutationText: denied.text,
            };
        "#
    });
    let (_token, result) = execute_tool(
        &engine,
        ToolExecuteInput {
            call_id: "root-e2e-1".into(),
            root_call_id: None,
            name: "exec".into(),
            arguments: script_args.to_string(),
            agent: session.id.clone(),
        },
    )
    .await
    .unwrap();
    assert!(!result.is_error, "unexpected error: {}", result.text());
    let output: Value = serde_json::from_str(&result.text()).unwrap();
    assert_eq!(output["lens"], json!([5, 4]));
    assert_eq!(output["mutationOk"], false);
    assert!(
        !output["mutationText"]
            .as_str()
            .unwrap()
            .contains("SHOULD_NOT_RUN"),
        "needs_approval tool must not execute without approval: {output}"
    );
    let meta = result.meta.as_ref().expect("meta");
    assert_eq!(meta["parallelCount"], 2);
    assert_eq!(meta["exclusiveCount"], 1);
    assert_eq!(meta["failedSubCalls"], 1);

    // 2. 验证卡片视图 present_call / present_result 与 tool:exec 提示词 TS 声明段
    let exec_tool = registry
        .view(&session.id)
        .into_iter()
        .find(|t| t.schema.name == "exec")
        .expect("exec registered");
    let call_view = exec_tool
        .executor
        .present_call(&script_args.to_string())
        .unwrap()
        .await
        .unwrap();
    assert_eq!(call_view["card"], "generic");
    assert_eq!(call_view["title"], "Batch echo and check approval guard");
    let result_view = exec_tool
        .executor
        .present_result(&script_args.to_string(), &result)
        .unwrap()
        .await
        .unwrap();
    let result_title = result_view["title"].as_str().unwrap();
    assert_eq!(result_title, "Batch echo and check approval guard");

    let toolset = registry.toolset(&session.id);
    // 按需加载：exec 未经 tool_search 加载前不占首轮系统提示词体积
    let unloaded_prompt = registry.system_prompt(&ftai_agent::registry::Assemble {
        session_id: &session.id,
        cwd: std::path::Path::new("."),
        events: &[],
        tools: &toolset.resident,
        deferred: &toolset.deferred,
    });
    assert!(
        !unloaded_prompt.contains("declare const tools:"),
        "tool:exec section must stay empty before exec is loaded, got:\n{unloaded_prompt}"
    );
    // 经 tool_search 加载 exec 后，应注入当前可见工具的 TypeScript 声明
    let mut loaded_tools = toolset.resident.clone();
    loaded_tools.extend(
        toolset
            .deferred
            .iter()
            .filter(|t| t.schema.name == "exec")
            .cloned(),
    );
    let prompt_sections = registry.system_prompt(&ftai_agent::registry::Assemble {
        session_id: &session.id,
        cwd: std::path::Path::new("."),
        events: &[],
        tools: &loaded_tools,
        deferred: &toolset.deferred,
    });
    assert!(
        prompt_sections.contains("declare const tools:")
            && prompt_sections
                .contains("read_echo(args: { key: string }): Promise<ToolCallResult>;"),
        "expected tool:exec section to contain TypeScript declarations, got:\n{prompt_sections}"
    );

    // 验证内部子调用以 ignorable 插件记录透出到会话流，供前端按原生工具卡片呈现
    let recorded = engine
        .session(&session.id)
        .unwrap()
        .unwrap()
        .viewed_events();
    let sub_calls: Vec<_> = recorded
        .iter()
        .filter(|ev| ev.kind == ftai_plugin_code_mode::scheduler::SUB_CALL_RECORD)
        .collect();
    let sub_results: Vec<_> = recorded
        .iter()
        .filter(|ev| ev.kind == ftai_plugin_code_mode::scheduler::SUB_RESULT_RECORD)
        .collect();
    assert_eq!(sub_calls.len(), 3);
    assert_eq!(sub_results.len(), 3);
    assert!(sub_calls.iter().all(|ev| ev.ignorable));
    assert!(sub_results.iter().all(|ev| ev.ignorable));

    // 3. 验证非法参数返回 INVALID_ARGS
    let (_token, bad) = execute_tool(
        &engine,
        ToolExecuteInput {
            call_id: "root-e2e-bad".into(),
            root_call_id: None,
            name: "exec".into(),
            arguments: json!({ "description": "   ", "code": "return 1" }).to_string(),
            agent: session.id.clone(),
        },
    )
    .await
    .unwrap();
    assert!(bad.is_error);
    assert_eq!(
        bad.error.as_ref().map(|e| e.code.as_str()),
        Some("INVALID_ARGS")
    );
}

#[tokio::test]
async fn large_rpc_payloads_survive_concurrent_sub_call_completion() {
    // 验证超过 BufReader 8KiB 块大小的 tool_call 载荷在并发子调用完成时不被 select 取消截断。
    let barrier = Arc::new(Barrier::new(2));
    let barrier_ref = barrier.clone();

    let executor = Arc::new(MockExecutor {
        tools: vec![simple_schema("fast"), simple_schema("big_write")],
        classifier: Arc::new(|_, _| ToolExecutionMode::Parallel),
        handler: Arc::new(move |_call_id, name, arguments| {
            let barrier = barrier_ref.clone();
            async move {
                let parsed: Value = serde_json::from_str(&arguments).unwrap();
                if name == "fast" {
                    barrier.wait().await;
                    Ok(ToolResult::ok("fast-done"))
                } else {
                    barrier.wait().await;
                    let len = parsed["body"].as_str().map_or(0, str::len);
                    Ok(ToolResult::ok(json!({ "len": len }).to_string()))
                }
            }
            .boxed()
        }),
    });

    let code = r#"
        const payload = "x".repeat(48 * 1024);
        const [a, b] = await Promise.all([
          tools.fast({}),
          tools.big_write({ body: payload }),
        ]);
        return { fast: a.text, len: b.json.len };
    "#;

    let outcome = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_large_rpc".into(),
            code: code.into(),
            args: json!({}),
        },
        default_limits(),
        executor,
    )
    .await;

    match outcome.status {
        RunStatus::Ok { output, .. } => {
            let v: Value = serde_json::from_str(&output).unwrap();
            assert_eq!(v["fast"], "fast-done");
            assert_eq!(v["len"], 48 * 1024);
        }
        RunStatus::Failed { code, message, .. } => panic!("failed {code}: {message}"),
    }
}

#[tokio::test]
async fn huge_return_value_truncates_cleanly_at_max_output_chars() {
    let executor = Arc::new(MockExecutor {
        tools: vec![],
        classifier: Arc::new(|_, _| ToolExecutionMode::Parallel),
        handler: Arc::new(|_, _, _| async { Ok(ToolResult::ok("ok")) }.boxed()),
    });

    let mut limits = default_limits();
    limits.max_output_chars = 1024;

    // 返回 5 MiB（大于 4 MiB RPC 帧上限）：worker 侧先按 maxOutputChars 截断，成功返回而非报 CODE_OUTPUT_TOO_LARGE。
    let outcome = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_huge_return".into(),
            code: r#"return "😀".repeat(2 * 1024 * 1024);"#.into(),
            args: json!({}),
        },
        limits,
        executor,
    )
    .await;

    match outcome.status {
        RunStatus::Ok {
            output, truncated, ..
        } => {
            assert!(truncated, "expected truncated=true");
            assert!(
                output.contains("...[output truncated at 1024 chars]"),
                "output: {output}"
            );
        }
        RunStatus::Failed { code, message, .. } => {
            panic!("expected truncated Ok, got {code}: {message}")
        }
    }
}

#[tokio::test]
async fn panicking_sub_call_releases_queue_slot_and_rejects_cleanly() {
    let executor = Arc::new(MockExecutor {
        tools: vec![simple_schema("boom"), simple_schema("after_boom")],
        classifier: Arc::new(|name, _| {
            if name == "boom" {
                ToolExecutionMode::Parallel
            } else {
                ToolExecutionMode::Exclusive
            }
        }),
        handler: Arc::new(|_call_id, name, _| {
            async move {
                if name == "boom" {
                    panic!("simulated executor panic");
                }
                Ok(ToolResult::ok("recovered"))
            }
            .boxed()
        }),
    });

    let code = r#"
        let errCode = "";
        try {
          await tools.boom({});
        } catch (e: any) {
          errCode = e.code || "";
        }
        const after = await tools.after_boom({});
        return { errCode, after: after.text };
    "#;

    let outcome = run_script(
        worker(),
        RunRequest {
            root_call_id: "call_panic".into(),
            code: code.into(),
            args: json!({}),
        },
        default_limits(),
        executor,
    )
    .await;

    match outcome.status {
        RunStatus::Ok { output, .. } => {
            let v: Value = serde_json::from_str(&output).unwrap();
            assert_eq!(v["errCode"], "SUB_CALL_FAILED");
            assert_eq!(v["after"], "recovered");
        }
        RunStatus::Failed { code, message, .. } => panic!("failed {code}: {message}"),
    }
    assert_eq!(outcome.summary.failed_count, 1);
    assert_eq!(outcome.summary.exclusive_count, 1);
}

/// 真实 `Turn` 全链路验证并发审批与轮次取消时的审计闭合：
/// 1. 同一 `run_code` 内 2 个并发只读子调用同时触发 `needs_approval`，`Interactions` 同时收到 2 张审批卡；
///    批准 1 张、拒绝 1 张后脚本完整拿到各自结果并正常结束轮次；
/// 2. 另一轮 `run_code` 子调用卡在审批卡时调用 `turn::cancel`，`approval/decided` 必须严格落在 `turn/end` 之前
///    （验证内联 `FuturesUnordered` 同步 Drop，不产生 `turn/end` 之后的孤立审批事件）。
#[tokio::test]
async fn concurrent_approvals_and_turn_cancellation_keep_audit_turn_enclosed() {
    use ftai_agent::engine::FollowItem;
    use ftai_agent::interactions::{InteractionItem, Outcome};
    use ftai_agent::registry::{TOOLS, Tool, ToolExecutor};
    use ftai_agent::remote::{ENGINE, EngineConfig};
    use ftai_agent::turn::{self, Mode, Prompt, Setup};
    use ftai_ext::{
        CompletionsCompat, MaxTokensField, ModelApi, ModelRoute, ModelSpec, RouteCredentials,
        ToolExecution,
    };
    use ftai_framework::{App, PluginStatus};
    use ftai_llm::LlmError;
    use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes};
    use ftai_remote::{REMOTE, Remote};
    use std::path::PathBuf;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    struct StaticGateway(String);
    impl CredentialSource for StaticGateway {
        fn credentials(
            &self,
            _provider: &str,
            _api: ModelApi,
        ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
            let base = self.0.clone();
            async move {
                Ok(RouteCredentials {
                    base_url: base,
                    api_key: Some("test-token".into()),
                    headers: Default::default(),
                })
            }
            .boxed()
        }
    }

    struct GatedParallelRead;
    impl ToolExecutor for GatedParallelRead {
        fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
            async move {
                let parsed: Value = serde_json::from_str(&exec.arguments).unwrap_or(json!({}));
                let id = parsed["id"].as_i64().unwrap_or(0);
                ToolResult::ok(json!({ "id": id, "status": "allowed" }).to_string())
            }
            .boxed()
        }

        fn concurrency_safe(&self, _arguments: &str) -> bool {
            true
        }
    }

    // 极简本地 OpenAI SSE 模拟网关：首次请求发出 `run_code` 调用，收到工具结果后返回 "done"。
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let script_to_run = Arc::new(Mutex::new(String::new()));
    let script_ref = script_to_run.clone();

    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let script_ref = script_ref.clone();
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                let mut header_end = None;
                let mut content_length = 0usize;
                loop {
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    if header_end.is_none()
                        && let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n")
                    {
                        let end = pos + 4;
                        header_end = Some(end);
                        let headers = String::from_utf8_lossy(&raw[..pos]);
                        for line in headers.lines() {
                            if let Some((k, v)) = line.split_once(':')
                                && k.eq_ignore_ascii_case("content-length")
                            {
                                content_length = v.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                    if let Some(end) = header_end
                        && raw.len() >= end + content_length
                    {
                        break;
                    }
                }
                let body_str = match header_end {
                    Some(end) => String::from_utf8_lossy(&raw[end..]).into_owned(),
                    None => String::new(),
                };
                let parsed: Value = serde_json::from_str(&body_str).unwrap_or(json!({}));
                let tool_result_count = parsed["messages"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|m| m["role"] == "tool")
                    .count();

                let sse = if tool_result_count >= 2 {
                    format!(
                        "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                        json!({ "choices": [{ "delta": { "content": "done" } }] }),
                        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
                    )
                } else if tool_result_count == 0 {
                    // 按需加载：第一步先通过 tool_search 加载 exec
                    format!(
                        "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                        json!({
                            "choices": [{
                                "delta": {
                                    "tool_calls": [{
                                        "index": 0,
                                        "id": "call_load_exec",
                                        "type": "function",
                                        "function": {
                                            "name": "tool_search",
                                            "arguments": json!({ "query": "select:exec" }).to_string(),
                                        }
                                    }]
                                }
                            }]
                        }),
                        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
                    )
                } else {
                    let code = script_ref.lock().clone();
                    let args = json!({
                        "description": "Concurrent gated reads",
                        "code": code,
                    })
                    .to_string();
                    format!(
                        "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                        json!({
                            "choices": [{
                                "delta": {
                                    "tool_calls": [{
                                        "index": 0,
                                        "id": "call_turn_rc",
                                        "type": "function",
                                        "function": {
                                            "name": "exec",
                                            "arguments": args,
                                        }
                                    }]
                                }
                            }]
                        }),
                        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
                    )
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    sse.len(),
                    sse
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            });
        }
    });

    let root = tempfile::tempdir().unwrap();
    let app = App::new();
    let routes = Arc::new(ModelRoutes::default());
    routes
        .register(
            app.context(),
            ModelRoute {
                provider: "mock".into(),
                display_name: "Mock".into(),
                models: vec![ModelSpec {
                    id: "mock-model".into(),
                    name: "Mock".into(),
                    api: ModelApi::OpenaiCompletions,
                    context_window: 128_000,
                    max_output_tokens: 4_096,
                    reasoning_efforts: Vec::new(),
                    default_reasoning_effort: None,
                    images: false,
                    hidden: false,
                    reserve_output: false,
                    verbosity: None,
                    compat: Some(ftai_ext::ModelCompat::Completions(CompletionsCompat {
                        supports_developer_role: false,
                        supports_store: false,
                        max_tokens_field: MaxTokensField::MaxTokens,
                        supports_reasoning_effort: false,
                    })),
                }],
            },
            Arc::new(StaticGateway(base_url)),
        )
        .unwrap();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    app.context().provide(LLM, routes).unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: root.path().join("host"),
        agents_home: root.path().join("agents"),
        default_cwd: root.path().to_path_buf(),
        http: ftai_llm::http_client().unwrap(),
    }))
    .unwrap();
    app.register(ftai_agent::deferred::plugin()).unwrap();
    app.register(ftai_plugin_code_mode::plugin()).unwrap();
    app.compose(&[
        ("agent", Value::Null),
        ("tool-search", Value::Null),
        ("code-mode", json!({ "worker": worker() })),
    ])
    .unwrap();

    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while app.status("code-mode").unwrap() != PluginStatus::Active {
        assert!(std::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let engine = app.context().get(ENGINE).unwrap();
    let registry = app.context().get(TOOLS).unwrap();
    let scope = app.context().child("gated-test");
    registry
        .register(
            &scope,
            None,
            Tool {
                schema: ToolSchema {
                    name: "gated_read".into(),
                    description: "approval-gated parallel read".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": { "id": { "type": "integer" } },
                        "required": ["id"]
                    }),
                },
                executor: Arc::new(GatedParallelRead),
                needs_approval: true,
            },
        )
        .unwrap();

    let mut watcher = engine.interactions().watch();

    // 场景 A：两个并行子调用同时弹审批卡，分别批准与拒绝
    *script_to_run.lock() = r#"
        const [r1, r2] = await Promise.all([
          tools.gated_read({ id: 1 }),
          tools.gated_read({ id: 2 }),
        ]);
        return { r1Ok: r1.ok, r2Ok: r2.ok, r1Id: r1.json?.id ?? null };
    "#
    .to_owned();

    let session_a = engine
        .create("turn-concurrent-approvals", None)
        .await
        .unwrap();
    let mut follow_a = session_a.follow(-1);
    turn::prompt(
        &engine,
        Prompt {
            session_id: session_a.id.clone(),
            request_id: "req-a".into(),
            texts: vec!["run batch".into()],
            attachments: Vec::new(),
            setup: Some(Setup {
                cwd: None,
                permission_preset: "workspace-write".into(),
                provider: "mock".into(),
                model: "mock-model".into(),
                reasoning_effort: None,
            }),
            mode: Mode::Queue,
            client_time_zone: None,
        },
    )
    .await
    .unwrap();

    // 必须同时收到两张待审批卡片（证明并发子调用各自独立申请审批、互不阻塞）
    let mut approvals = Vec::new();
    while approvals.len() < 2 {
        let item = tokio::time::timeout(Duration::from_secs(10), watcher.recv())
            .await
            .expect("timed out waiting for concurrent approvals")
            .expect("watcher closed");
        if let InteractionItem::Approval { id, arguments, .. } = item {
            approvals.push((id, arguments.unwrap_or_default()));
        }
    }
    for (id, args_str) in approvals {
        let parsed: Value = serde_json::from_str(&args_str).unwrap_or(json!({}));
        let decision = if parsed["id"] == 1 {
            Outcome::AllowedOnce
        } else {
            Outcome::Rejected
        };
        assert!(engine.interactions().respond(&id, decision));
    }

    let mut saw_result_a = None;
    let mut saw_end_a = false;
    while !saw_end_a {
        let item = tokio::time::timeout(Duration::from_secs(10), follow_a.recv())
            .await
            .expect("timed out waiting for turn A end")
            .expect("follow closed");
        if let FollowItem::Event { event } = item {
            if event["type"] == "tool/result" {
                saw_result_a = Some(event);
            } else if event["type"] == "turn/end" {
                saw_end_a = true;
            }
        }
    }
    let result_event = saw_result_a.expect("expected tool/result for exec");
    let result_text = result_event["data"]["message"]["content"][0]["text"]
        .as_str()
        .unwrap();
    let parsed_out: Value = serde_json::from_str(result_text).unwrap();
    assert_eq!(parsed_out["r1Ok"], true);
    assert_eq!(parsed_out["r1Id"], 1);
    assert_eq!(parsed_out["r2Ok"], false);

    // 场景 B：子调用卡在审批卡时取消轮次，验证 approval/decided 严格落在 turn/end 之前且卡片已撤回
    *script_to_run.lock() = r#"
        await tools.gated_read({ id: 99 });
        return "never";
    "#
    .to_owned();

    let session_b = engine.create("turn-cancel-approval", None).await.unwrap();
    let mut follow_b = session_b.follow(-1);
    turn::prompt(
        &engine,
        Prompt {
            session_id: session_b.id.clone(),
            request_id: "req-b".into(),
            texts: vec!["run and cancel".into()],
            attachments: Vec::new(),
            setup: Some(Setup {
                cwd: None,
                permission_preset: "workspace-write".into(),
                provider: "mock".into(),
                model: "mock-model".into(),
                reasoning_effort: None,
            }),
            mode: Mode::Queue,
            client_time_zone: None,
        },
    )
    .await
    .unwrap();

    // 等审批卡弹出
    let pending_id = loop {
        let item = tokio::time::timeout(Duration::from_secs(10), watcher.recv())
            .await
            .expect("timed out waiting for approval card")
            .expect("watcher closed");
        if let InteractionItem::Approval { id, session_id, .. } = item
            && session_id == session_b.id
        {
            break id;
        }
    };

    // 取消该轮
    turn::cancel(&engine, &session_b.id).unwrap();

    // 确认审批卡被撤回
    loop {
        let item = tokio::time::timeout(Duration::from_secs(10), watcher.recv())
            .await
            .expect("timed out waiting for approval withdrawal")
            .expect("watcher closed");
        if let InteractionItem::Resolved { id } = item
            && id == pending_id
        {
            break;
        }
    }

    // 收集该轮事件直到 turn/end，校验 approval/asked 与 approval/decided 均严格在 turn/end 之前
    let mut kinds = Vec::new();
    loop {
        let item = tokio::time::timeout(Duration::from_secs(10), follow_b.recv())
            .await
            .expect("timed out waiting for turn B end")
            .expect("follow closed");
        if let FollowItem::Event { event } = item {
            let kind = event["type"].as_str().unwrap_or("").to_owned();
            let done = kind == "turn/end";
            kinds.push(kind);
            if done {
                break;
            }
        }
    }
    let pos_asked = kinds
        .iter()
        .position(|k| k == "approval/asked")
        .expect("missing approval/asked");
    let pos_decided = kinds
        .iter()
        .position(|k| k == "approval/decided")
        .expect("missing approval/decided before turn/end");
    let pos_result = kinds
        .iter()
        .rposition(|k| k == "tool/result")
        .expect("missing tool/result");
    let pos_end = kinds
        .iter()
        .position(|k| k == "turn/end")
        .expect("missing turn/end");
    assert!(
        pos_asked < pos_decided && pos_decided < pos_result && pos_result < pos_end,
        "audit order must be turn-enclosed (asked < decided < tool/result < turn/end), got: {kinds:?}"
    );
}

#[tokio::test]
async fn session_state_persists_across_calls_and_isolates_sessions() {
    use ftai_plugin_code_mode::runtime::run_script_with_state;
    use ftai_plugin_code_mode::state::SessionStateStore;

    let store = SessionStateStore::new(4, 16, 4096);
    let exec = Arc::new(MockExecutor {
        tools: Vec::new(),
        classifier: Arc::new(|_, _| ToolExecutionMode::Parallel),
        handler: Arc::new(|_, _, _| futures::future::ready(Ok(ToolResult::ok("ok"))).boxed()),
    });

    // 1. 会话 A 第 1 次 run_code 写入中间状态（含普通对象与显式 null）
    let first = run_script_with_state(
        worker(),
        RunRequest {
            root_call_id: "state-1".into(),
            code: r#"
                await state.set("flagged", [{ file: "a.rs", score: 9 }, { file: "b.rs", score: 7 }]);
                await state.set("explicitNull", null);
                const missing = await state.get("does_not_exist");
                return { keys: await state.keys(), missingIsUndefined: missing === undefined };
            "#
            .into(),
            args: json!({}),
        },
        default_limits(),
        exec.clone(),
        Some(store.for_session("session-A")),
    )
    .await;
    match first.status {
        RunStatus::Ok { output, .. } => {
            let parsed: Value = serde_json::from_str(&output).expect("valid json");
            assert_eq!(parsed["keys"], json!(["explicitNull", "flagged"]));
            assert_eq!(parsed["missingIsUndefined"], json!(true));
        }
        other => panic!("expected Ok on first state call, got {other:?}"),
    }

    // 2. 会话 B 必须完全看不到会话 A 的状态
    let other_session = run_script_with_state(
        worker(),
        RunRequest {
            root_call_id: "state-b".into(),
            code: r#"
                const got = await state.get("flagged");
                return { keys: await state.keys(), isUndefined: got === undefined };
            "#
            .into(),
            args: json!({}),
        },
        default_limits(),
        exec.clone(),
        Some(store.for_session("session-B")),
    )
    .await;
    match other_session.status {
        RunStatus::Ok { output, .. } => {
            let parsed: Value = serde_json::from_str(&output).expect("valid json");
            assert_eq!(parsed["keys"], json!([]));
            assert_eq!(parsed["isUndefined"], json!(true));
        }
        other => panic!("expected Ok on isolated session B, got {other:?}"),
    }

    // 3. 会话 A 第 2 次 run_code（全新 worker 进程）读回第 1 次保存的状态，并验证 delete/clear 与容量上限
    let second = run_script_with_state(
        worker(),
        RunRequest {
            root_call_id: "state-2".into(),
            code: r#"
                const flagged = await state.get("flagged");
                const explicitNull = await state.get("explicitNull");
                const deleted = await state.delete("explicitNull");
                let limitErr = null;
                try {
                    await state.set("tooBig", "x".repeat(5000));
                } catch (err) {
                    limitErr = err && err.code;
                }
                const cleared = await state.clear();
                return {
                    count: flagged.length,
                    firstFile: flagged[0].file,
                    explicitNullIsNull: explicitNull === null,
                    deleted,
                    limitErr,
                    cleared,
                    afterClearKeys: await state.keys(),
                };
            "#
            .into(),
            args: json!({}),
        },
        default_limits(),
        exec,
        Some(store.for_session("session-A")),
    )
    .await;
    match second.status {
        RunStatus::Ok { output, .. } => {
            let parsed: Value = serde_json::from_str(&output).expect("valid json");
            assert_eq!(parsed["count"], json!(2));
            assert_eq!(parsed["firstFile"], json!("a.rs"));
            assert_eq!(parsed["explicitNullIsNull"], json!(true));
            assert_eq!(parsed["deleted"], json!(true));
            assert_eq!(parsed["limitErr"], json!("STATE_LIMIT_EXCEEDED"));
            assert_eq!(parsed["cleared"], json!(1));
            assert_eq!(parsed["afterClearKeys"], json!([]));
        }
        other => panic!("expected Ok on second state call, got {other:?}"),
    }
}

#[tokio::test]
async fn codex_primitives_and_sandbox_hardening() {
    use ftai_plugin_code_mode::runtime::run_script_with_state;
    use ftai_plugin_code_mode::state::SessionStateStore;
    let executor = Arc::new(MockExecutor {
        tools: vec![
            ToolSchema {
                name: "my-tool".into(),
                description: "Hyphenated tool".into(),
                parameters: json!({
                    "type": "object",
                    "properties": { "val": { "type": "integer" } },
                    "required": ["val"]
                }),
            },
            simple_schema("delay_echo"),
        ],
        classifier: Arc::new(|_, _| ToolExecutionMode::Parallel),
        handler: Arc::new(|_id, name, arguments| {
            async move {
                let parsed: Value = serde_json::from_str(&arguments).unwrap_or(Value::Null);
                if name == "my-tool" {
                    let val = parsed["val"].as_i64().unwrap_or(0);
                    return Ok(ToolResult::ok(json!({ "doubled": val * 2 }).to_string()));
                }
                if name == "delay_echo" {
                    let ms = parsed["ms"].as_u64().unwrap_or(0);
                    if ms > 0 {
                        tokio::time::sleep(Duration::from_millis(ms)).await;
                    }
                    return Ok(ToolResult::ok(json!({ "tag": parsed["tag"] }).to_string()));
                }
                Ok(ToolResult::error("unknown"))
            }
            .boxed()
        }),
    });

    let state_store = SessionStateStore::default();
    let handle = state_store.for_session("codex-session");

    // 1. 验证 ALL_TOOLS、归一化工具名、store/load、as_settled、text()、exit() 与沙箱删除危险全局
    let first = run_script_with_state(
        worker(),
        RunRequest {
            root_call_id: "codex-1".into(),
            code: r#"
                const sandboxCheck = {
                  atomics: typeof globalThis.Atomics,
                  sab: typeof globalThis.SharedArrayBuffer,
                  wasm: typeof globalThis.WebAssembly,
                };
                const myMeta = ALL_TOOLS.find((t) => t.name === "my_tool");
                const res = await tools.my_tool({ val: 21 });
                await store("answer", res.json.doubled);
                const settledOrder: string[] = [];
                await stream_settled(
                  [
                    tools.delay_echo({ tag: "slow", ms: 60 }),
                    tools.delay_echo({ tag: "fast", ms: 5 }),
                  ],
                  (item) => {
                    if (item.status === "fulfilled") {
                      settledOrder.push(item.value.json.tag);
                    }
                  }
                );
                text({
                  sandboxCheck,
                  signature: myMeta?.signature ?? "",
                  toolName: myMeta?.toolName ?? "",
                  doubled: res.json.doubled,
                  settledOrder,
                });
                exit();
                text("SHOULD_NOT_APPEAR");
            "#
            .into(),
            args: json!({}),
        },
        default_limits(),
        executor.clone(),
        Some(handle.clone()),
    )
    .await;

    match first.status {
        RunStatus::Ok { output, .. } => {
            let v: Value = serde_json::from_str(&output).expect("valid json from text()");
            assert_eq!(v["sandboxCheck"]["atomics"], "undefined");
            assert_eq!(v["sandboxCheck"]["sab"], "undefined");
            assert_eq!(v["sandboxCheck"]["wasm"], "undefined");
            assert_eq!(v["toolName"], "my-tool");
            assert!(
                v["signature"]
                    .as_str()
                    .unwrap()
                    .contains("my_tool(args: { val: number }): Promise<ToolCallResult>;"),
                "unexpected signature: {}",
                v["signature"]
            );
            assert_eq!(v["doubled"], 42);
            assert_eq!(v["settledOrder"], json!(["fast", "slow"]));
            assert!(!output.contains("SHOULD_NOT_APPEAR"));
        }
        other => panic!("expected Ok, got {other:?}"),
    }

    // 2. 第二次调用通过 load() 读回 store() 的值，并验证 store(key, undefined) 删除语义
    let second = run_script_with_state(
        worker(),
        RunRequest {
            root_call_id: "codex-2".into(),
            code: r#"
                const loaded = await load("answer");
                await store("answer", undefined);
                const afterDelete = await load("answer");
                exit({ loaded, afterDeleteIsUndefined: afterDelete === undefined });
            "#
            .into(),
            args: json!({}),
        },
        default_limits(),
        executor,
        Some(handle),
    )
    .await;

    match second.status {
        RunStatus::Ok { output, .. } => {
            let v: Value = serde_json::from_str(&output).expect("valid json from exit(val)");
            assert_eq!(v["loaded"], 42);
            assert_eq!(v["afterDeleteIsUndefined"], true);
        }
        other => panic!("expected Ok on load(), got {other:?}"),
    }
}

#[tokio::test]
async fn image_passthrough_forwards_seen_attachments_and_rejects_forged_ids() {
    use ftai_ext::{ImageMediaType, ImageRef, ToolContent};

    let real_attachment = ImageRef {
        attachment_id: "sha256:legit-image-1".into(),
        media_type: ImageMediaType::Png,
        width: 320,
        height: 240,
        bytes: 4096,
        name: Some("chart.png".into()),
        original_dimensions: None,
    };
    let expected = real_attachment.clone();

    let executor = Arc::new(MockExecutor {
        tools: vec![simple_schema("read_image")],
        classifier: Arc::new(|_, _| ToolExecutionMode::Parallel),
        handler: Arc::new(move |_id, _name, _args| {
            let att = real_attachment.clone();
            async move {
                Ok(ToolResult::with_content(vec![
                    ToolContent::text("loaded chart"),
                    ToolContent::Image { attachment: att },
                ]))
            }
            .boxed()
        }),
    });

    let outcome = run_script(
        worker(),
        RunRequest {
            root_call_id: "img-1".into(),
            code: r#"
                const res = await tools.read_image({});
                image(res);
                // 尝试伪造未在本次执行中返回过的附件 ID，宿主必须静默丢弃不放行
                image({ attachmentId: "sha256:forged-other-session" });
                text("Chart attached");
            "#
            .into(),
            args: json!({}),
        },
        default_limits(),
        executor,
    )
    .await;

    match outcome.status {
        RunStatus::Ok { output, images, .. } => {
            assert_eq!(output, "Chart attached");
            assert_eq!(images, vec![expected]);
        }
        other => panic!("expected Ok with image, got {other:?}"),
    }
}

#[tokio::test]
async fn standby_worker_pool_prewarms_and_serves_consecutive_exec_calls() {
    use ftai_plugin_code_mode::runtime::{StandbyWorkerPool, run_script_with_options};

    let executor = Arc::new(MockExecutor {
        tools: vec![simple_schema("ping")],
        classifier: Arc::new(|_, _| ToolExecutionMode::Parallel),
        handler: Arc::new(|_, _, _| async { Ok(ToolResult::ok("pong")) }.boxed()),
    });

    let pool = StandbyWorkerPool::default();
    assert!(
        !pool.has_standby(),
        "pool should start lazy with no idle worker"
    );

    for i in 0..3 {
        let outcome = run_script_with_options(
            worker(),
            RunRequest {
                root_call_id: format!("pool-{i}"),
                code: format!(
                    r#"
                    // 验证每次调用都是干净隔离的新进程（全局变量不会泄漏到下一次）
                    const hadLeak = Boolean((globalThis as any).__leaked);
                    (globalThis as any).__leaked = true;
                    const r = await tools.ping({{}});
                    text({{ i: {i}, hadLeak, text: r.text }});
                    "#
                ),
                args: json!({}),
            },
            default_limits(),
            executor.clone(),
            None,
            Some(&pool),
        )
        .await;
        match outcome.status {
            RunStatus::Ok { output, .. } => {
                let v: Value = serde_json::from_str(&output).expect("valid json");
                assert_eq!(v["i"], i);
                assert_eq!(v["hadLeak"], false);
                assert_eq!(v["text"], "pong");
            }
            other => panic!("expected Ok on pooled call {i}, got {other:?}"),
        }
        assert!(
            pool.has_standby(),
            "pool should prewarm next standby worker"
        );
    }
}
