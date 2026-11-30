//! `ftai run` 对着一个假的后台服务跑（本机 WebSocket，按宿主协议的帧收发）：测试脚本逐个核对它发来的请求、按需应答与推送。
//! 场景：跑一轮、续会话、代答审批与提问、超时、Ctrl-C、连接断开、stdout 的下游先走。

use std::sync::Arc;

use futures::{SinkExt, StreamExt};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

use super::*;
use crate::host::Endpoint;
use crate::messages::Lang;

const EN: Text = Text::new(Lang::En, crate::style::Style::PLAIN);
const WAIT: Duration = Duration::from_secs(5);

/// 假的后台服务：收到的请求逐条交给测试，测试给的帧原样发回去。
struct FakeHost {
    requests: mpsc::UnboundedReceiver<Value>,
    frames: mpsc::UnboundedSender<Option<Value>>,
}

impl FakeHost {
    async fn start() -> (FakeHost, String) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        let (to_test, requests) = mpsc::unbounded_channel();
        let (frames, mut outgoing) = mpsc::unbounded_channel::<Option<Value>>();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let (mut sink, mut incoming) = socket.split();
            loop {
                tokio::select! {
                    frame = incoming.next() => match frame {
                        Some(Ok(Message::Text(text))) => {
                            let _ = to_test.send(serde_json::from_str::<Value>(&text).unwrap());
                        }
                        Some(Ok(_)) => {}
                        _ => return,
                    },
                    frame = outgoing.recv() => match frame {
                        Some(Some(frame)) => sink.send(Message::text(frame.to_string())).await.unwrap(),
                        // 测试要断开连接
                        Some(None) => {
                            let _ = sink.close().await;
                            return;
                        }
                        // 测试脚本跑完了：连接留着，等客户端自己断开
                        None => {
                            while let Some(Ok(_)) = incoming.next().await {}
                            return;
                        }
                    },
                }
            }
        });
        (FakeHost { requests, frames }, url)
    }

    /// 下一个请求必须是 `method`，返回它的 id 与参数。取消订阅（`{cancel}`，结束时丢掉流发的）跳过。
    async fn expect(&mut self, method: &str) -> (u64, Value) {
        loop {
            let request = tokio::time::timeout(WAIT, self.requests.recv())
                .await
                .unwrap_or_else(|_| panic!("no {method} within {WAIT:?}"))
                .unwrap();
            if request.get("cancel").is_some() {
                continue;
            }
            assert_eq!(request["method"], method, "{request}");
            return (request["id"].as_u64().unwrap(), request["params"].clone());
        }
    }

    fn send(&self, frame: Value) {
        self.frames.send(Some(frame)).unwrap();
    }

    fn reply(&self, id: u64, result: Value) {
        self.send(json!({ "id": id, "result": result }));
    }

    fn push(&self, id: u64, item: Value) {
        self.send(json!({ "id": id, "item": item }));
    }

    fn event(&self, follow: u64, event: Value) {
        self.push(follow, json!({ "type": "event", "event": event }));
    }

    fn disconnect(&self) {
        self.frames.send(None).unwrap();
    }

    /// `host.attend` 到 `session.prompt`，新建会话时的那一串；返回会话 id 与两条流的 id。
    async fn started(&mut self) -> Started {
        let (attend, _) = self.expect("host.attend").await;
        self.push(attend, Value::Null);
        let (create, params) = self.expect("session.create").await;
        assert_eq!(
            params["model"],
            json!({ "provider": "ftai", "model": "flash" })
        );
        self.reply(create, Value::Null);
        self.subscribed(params["sessionId"].as_str().unwrap()).await
    }

    /// 订阅审批、跟随会话与发送这三个请求。
    async fn subscribed(&mut self, session_id: &str) -> Started {
        let (interactions, _) = self.expect("interactions.watch").await;
        let (follow, params) = self.expect("session.follow").await;
        assert_eq!(params["sessionId"], session_id);
        let (prompt, prompted) = self.expect("session.prompt").await;
        self.reply(prompt, Value::Null);
        Started {
            session_id: session_id.to_owned(),
            interactions,
            follow,
            follow_params: params,
            prompted,
        }
    }

    fn completes(&self, follow: u64, text: &str) {
        self.event(follow, json!({ "seq": 1, "type": "turn/start" }));
        self.event(
            follow,
            json!({ "seq": 2, "type": "assistant/message", "data": { "message": { "content": [{ "type": "text", "text": text }] } } }),
        );
        self.event(
            follow,
            json!({ "seq": 3, "type": "turn/end", "data": { "reason": { "kind": "completed" } } }),
        );
    }
}

struct Started {
    session_id: String,
    interactions: u64,
    follow: u64,
    follow_params: Value,
    prompted: Value,
}

/// 收集输出；`broken_after` 行之后 stdout 写不进去（下游走了）。
#[derive(Default)]
struct Captured {
    out: Vec<String>,
    err: Vec<String>,
    broken_after: Option<usize>,
}

impl Console for Captured {
    fn out(&mut self, line: &str) -> io::Result<()> {
        if self.broken_after == Some(self.out.len()) {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        self.out.push(line.to_owned());
        Ok(())
    }

    fn err(&mut self, line: &str) {
        self.err.push(line.to_owned());
    }
}

impl Captured {
    fn records(&self) -> Vec<Value> {
        self.out
            .iter()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }
}

fn run_args(line: &[&str]) -> RunArgs {
    let mut all = vec!["--provider", "ftai", "--model", "flash"];
    all.extend_from_slice(line);
    parse(&all).unwrap()
}

/// 跑一轮，同时让 `script` 扮演后台服务；`interrupt` 发 true 等于按 Ctrl-C。
async fn scenario<F, Fut>(args: RunArgs, console: Captured, script: F) -> (u8, Captured)
where
    F: FnOnce(FakeHost, Arc<watch::Sender<bool>>) -> Fut,
    Fut: Future<Output = ()>,
{
    let (host, url) = FakeHost::start().await;
    let client = Client::connect(&Endpoint { url, pid: 0 }).await.unwrap();
    // 发送端留在这里：都丢掉时 `interrupted` 立即返回，看起来像按了 Ctrl-C
    let interrupt = Arc::new(watch::channel(false).0);
    let mut stops = Stops::new(args.timeout, interrupt.subscribe());
    let mut console = console;
    let code = {
        let mut turn = Turn::new(EN, &args, &mut console, Instant::now());
        let (code, ()) = tokio::join!(
            turn.drive(&client, "fix the tests", &mut stops),
            script(host, interrupt.clone())
        );
        code
    };
    (code, console)
}

#[tokio::test]
async fn a_turn_writes_its_events_then_the_result() {
    let (code, console) = scenario(
        run_args(&["--json"]),
        Captured::default(),
        |mut host, _| async move {
            let started = host.started().await;
            assert!(started.session_id.starts_with("session-"));
            assert!(started.follow_params.get("afterSeq").is_none());
            let setup = &started.prompted["setup"];
            assert_eq!(started.prompted["texts"], json!(["fix the tests"]));
            assert_eq!(setup["provider"], "ftai");
            assert_eq!(setup["model"], "flash");
            assert_eq!(setup["permissionPreset"], "workspace-write");
            assert!(setup.get("reasoningEffort").is_none());
            // 流式片段不写出来，只写落盘的事件
            host.push(started.follow, json!({ "type": "chunk" }));
            host.completes(started.follow, "done");
        },
    )
    .await;
    assert_eq!(code, OK);
    let records = console.records();
    assert_eq!(records.len(), 4);
    assert!(records[..3].iter().all(|record| record["type"] == "event"));
    assert_eq!(records[1]["event"]["type"], "assistant/message");
    let result = &records[3];
    let keys: Vec<&str> = result
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        [
            "type",
            "sessionId",
            "model",
            "provider",
            "preset",
            "durationMs",
            "reason",
            "text"
        ]
    );
    assert_eq!(result["reason"], json!({ "kind": "completed" }));
    assert_eq!(result["text"], "done");
    assert!(console.err.is_empty());
}

#[tokio::test]
async fn without_json_only_the_reply_is_written_and_a_failed_turn_says_why() {
    let (code, console) = scenario(run_args(&["--reasoning", "high"]), Captured::default(), |mut host, _| async move {
        let started = host.started().await;
        assert_eq!(started.prompted["setup"]["reasoningEffort"], "high");
        host.event(started.follow, json!({ "seq": 1, "type": "turn/start" }));
        host.event(
            started.follow,
            json!({ "seq": 2, "type": "assistant/message", "data": { "message": { "content": [{ "type": "text", "text": "half\n" }] } } }),
        );
        host.event(
            started.follow,
            json!({ "seq": 3, "type": "turn/end", "data": { "reason": { "kind": "error", "message": "boom" } } }),
        );
    })
    .await;
    assert_eq!(code, FAILED);
    assert_eq!(console.out, ["half"]);
    assert_eq!(console.err.len(), 1);
    assert!(console.err[0].contains("boom"), "{:?}", console.err);
}

#[tokio::test]
async fn continuing_a_session_follows_after_its_history() {
    let (code, console) = scenario(run_args(&["--session", "s1", "--json"]), Captured::default(), |mut host, _| async move {
        let (attend, _) = host.expect("host.attend").await;
        host.push(attend, Value::Null);
        let (events, params) = host.expect("session.events").await;
        assert_eq!(params, json!({ "sessionId": "s1" }));
        host.reply(events, json!([{ "seq": 6, "type": "turn/start" }, { "seq": 7, "type": "turn/end", "data": { "reason": { "kind": "completed" } } }]));
        let started = host.subscribed("s1").await;
        assert_eq!(started.follow_params["afterSeq"], 7);
        // 打开写句柄时补写的上一轮的结束：不算这一轮的
        host.event(
            started.follow,
            json!({ "seq": 8, "type": "turn/end", "data": { "reason": { "kind": "interrupted" } } }),
        );
        host.completes(started.follow, "again");
    })
    .await;
    assert_eq!(code, OK);
    let result = console.records().pop().unwrap();
    assert_eq!(result["sessionId"], "s1");
    assert_eq!(result["text"], "again");
}

#[tokio::test]
async fn an_unknown_session_fails() {
    let (code, console) = scenario(
        run_args(&["--session", "nope", "--json"]),
        Captured::default(),
        |mut host, _| async move {
            let (attend, _) = host.expect("host.attend").await;
            host.push(attend, Value::Null);
            let (events, _) = host.expect("session.events").await;
            host.reply(events, json!([]));
        },
    )
    .await;
    assert_eq!(code, FAILED);
    assert_eq!(console.records()[0]["type"], "error");
    assert!(console.err[0].contains("nope"));
}

#[tokio::test]
async fn approvals_and_questions_of_this_session_are_answered_and_others_left_alone() {
    let (code, console) = scenario(run_args(&["--json"]), Captured::default(), |mut host, _| async move {
        let started = host.started().await;
        let own = started.session_id.as_str();
        host.push(started.interactions, json!({ "type": "approval", "id": "other", "sessionId": "desktop", "toolName": "shell" }));
        host.push(started.interactions, json!({ "type": "approval", "id": "a1", "sessionId": own, "toolName": "shell" }));
        host.push(started.interactions, json!({ "type": "question", "id": "q1", "sessionId": own }));
        // 按推送的先后处理：先到的是 a1 的答复，说明别的会话的那条没答
        let (_, rejected) = host.expect("approval.respond").await;
        assert_eq!(rejected, json!({ "id": "a1", "outcome": "rejected" }));
        let (_, closed) = host.expect("question.answer").await;
        assert_eq!(closed, json!({ "id": "q1", "answers": null }));
        host.completes(started.follow, "ok");
    })
    .await;
    assert_eq!(code, OK);
    let interactions: Vec<Value> = console
        .records()
        .into_iter()
        .filter(|record| record["type"] == "interaction")
        .collect();
    assert_eq!(interactions.len(), 2);
    assert_eq!(interactions[0]["kind"], "approval");
    assert_eq!(interactions[0]["toolName"], "shell");
    assert_eq!(interactions[0]["outcome"], "rejected");
    assert_eq!(interactions[1]["kind"], "question");
    assert_eq!(interactions[1]["outcome"], "cancelled");
}

#[tokio::test]
async fn timing_out_cancels_the_turn() {
    let (code, console) = scenario(
        run_args(&["--json", "--timeout", "0.3"]),
        Captured::default(),
        |mut host, _| async move {
            let started = host.started().await;
            let (cancel, params) = host.expect("session.cancel").await;
            assert_eq!(params, json!({ "sessionId": started.session_id }));
            host.reply(cancel, Value::Null);
        },
    )
    .await;
    assert_eq!(code, TIMED_OUT);
    let result = console.records().pop().unwrap();
    assert_eq!(result["type"], "result");
    assert_eq!(result["reason"], json!({ "kind": "timeout" }));
    assert!(console.err[0].contains("0.3"), "{:?}", console.err);
}

#[tokio::test]
async fn ctrl_c_cancels_the_turn() {
    let (code, console) = scenario(
        run_args(&["--json"]),
        Captured::default(),
        |mut host, interrupt| async move {
            let started = host.started().await;
            interrupt.send(true).unwrap();
            let (cancel, params) = host.expect("session.cancel").await;
            assert_eq!(params, json!({ "sessionId": started.session_id }));
            host.reply(cancel, Value::Null);
        },
    )
    .await;
    assert_eq!(code, STOPPED);
    assert!(console.out.is_empty());
}

#[tokio::test]
async fn losing_the_host_fails() {
    let (code, console) = scenario(
        run_args(&[]),
        Captured::default(),
        |mut host, _| async move {
            host.started().await;
            host.disconnect();
        },
    )
    .await;
    assert_eq!(code, FAILED);
    assert!(console.err[0].contains("lost"), "{:?}", console.err);
}

#[tokio::test]
async fn a_closed_stdout_cancels_the_turn() {
    let console = Captured {
        broken_after: Some(0),
        ..Captured::default()
    };
    let (code, _) = scenario(run_args(&["--json"]), console, |mut host, _| async move {
        let started = host.started().await;
        host.event(started.follow, json!({ "seq": 1, "type": "turn/start" }));
        let (cancel, _) = host.expect("session.cancel").await;
        host.reply(cancel, Value::Null);
    })
    .await;
    assert_eq!(code, FAILED);
}

#[tokio::test]
async fn a_rejected_prompt_fails_with_the_hosts_reason() {
    let (code, console) = scenario(run_args(&[]), Captured::default(), |mut host, _| async move {
        let (attend, _) = host.expect("host.attend").await;
        host.push(attend, Value::Null);
        let (create, _) = host.expect("session.create").await;
        host.reply(create, Value::Null);
        host.expect("interactions.watch").await;
        host.expect("session.follow").await;
        let (prompt, _) = host.expect("session.prompt").await;
        host.send(json!({ "id": prompt, "error": { "code": "provider_unavailable", "message": "no route ftai" } }));
    })
    .await;
    assert_eq!(code, FAILED);
    assert!(
        console.err[0].contains("provider_unavailable"),
        "{:?}",
        console.err
    );
}

/// 模型不对时建会话就被拒：按宿主的原因失败，不再订阅、不发送，宿主上也就没有这个会话。
#[tokio::test]
async fn an_unavailable_model_fails_before_the_session_exists() {
    let (code, console) = scenario(run_args(&[]), Captured::default(), |mut host, _| async move {
        let (attend, _) = host.expect("host.attend").await;
        host.push(attend, Value::Null);
        let (create, _) = host.expect("session.create").await;
        host.send(json!({ "id": create, "error": { "code": "prompt_rejected", "message": "model flash is not available" } }));
    })
    .await;
    assert_eq!(code, FAILED);
    assert!(
        console.err[0].contains("model flash is not available"),
        "{:?}",
        console.err
    );
}

/// 宿主等过了路由的第一次加载还是没有：按原因说清楚该怎么办。
#[tokio::test]
async fn an_unavailable_route_says_why() {
    let (code, console) = scenario(
        run_args(&[]),
        Captured::default(),
        |mut host, _| async move {
            let (attend, _) = host.expect("host.attend").await;
            host.push(attend, Value::Null);
            let (create, _) = host.expect("session.create").await;
            host.reply(create, Value::Null);
            host.expect("interactions.watch").await;
            host.expect("session.follow").await;
            let (prompt, _) = host.expect("session.prompt").await;
            host.send(json!({ "id": prompt, "error": {
            "code": "llm/provider-unavailable",
            "message": "provider ftai is not available (signed-out)",
            "details": { "provider": "ftai", "reason": "signed-out" },
        } }));
        },
    )
    .await;
    assert_eq!(code, FAILED);
    assert!(console.err[0].contains("ftai login"), "{:?}", console.err);
    assert!(
        !console.err[0].contains("llm/provider-unavailable"),
        "{:?}",
        console.err
    );
}

// ── 参数 ────────────────────────────────────────────────────────────────

#[test]
fn options_and_the_task_are_parsed() {
    let args = parse(&[
        "fix",
        "--provider=ftai",
        "--model",
        "m",
        "the",
        "--json",
        "tests",
    ])
    .unwrap();
    assert_eq!(args.provider.as_deref(), Some("ftai"));
    assert_eq!(args.model.as_deref(), Some("m"));
    assert!(args.json);
    assert_eq!(args.task, ["fix", "the", "tests"]);
    assert_eq!(args.preset, "workspace-write");
    assert_eq!(args.timeout, Duration::from_secs(1800));
    assert!(args.cwd.is_absolute());

    let args = parse(&[
        "--provider",
        "p",
        "--model",
        "m",
        "--timeout",
        "2.5",
        "--preset",
        "read-only",
        "--",
        "--json",
        "-",
    ])
    .unwrap();
    assert!(!args.json);
    assert_eq!(args.task, ["--json", "-"]);
    assert_eq!(args.timeout, Duration::from_millis(2500));
    assert_eq!(args.preset, "read-only");

    // 省略 --provider 和 --model 时正常解析，由运行时自动选择默认模型
    let args = parse(&["summarize"]).unwrap();
    assert_eq!(args.provider, None);
    assert_eq!(args.model, None);
    assert_eq!(args.task, ["summarize"]);
}

#[test]
fn bad_options_are_reported() {
    assert_eq!(
        parse(&["--provider", "p", "--model", "m", "--verbose"]),
        Err(BadArgs::UnknownOption("--verbose".into()))
    );
    assert_eq!(
        parse(&["--provider", "p", "--model"]),
        Err(BadArgs::MissingValue("--model".into()))
    );
    for timeout in ["0", "-1", "soon", ""] {
        assert_eq!(
            parse(&["--provider", "p", "--model", "m", "--timeout", timeout]),
            Err(BadArgs::BadTimeout),
            "{timeout}"
        );
    }
    let file = std::env::current_exe().unwrap();
    let file = file.to_str().unwrap();
    assert!(matches!(
        parse(&["--provider", "p", "--model", "m", "--cwd", file]),
        Err(BadArgs::NotADirectory(_))
    ));
}

#[test]
fn the_task_comes_from_the_command_line_or_stdin() {
    let args = |line: &[&str]| line.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>();
    let unread = || -> String { panic!("stdin should not be read") };
    assert_eq!(task(&args(&["a", "b"]), true, unread), Ok("a b".to_owned()));
    assert_eq!(
        task(&args(&["-"]), true, || "piped".to_owned()),
        Ok("piped".to_owned())
    );
    assert_eq!(
        task(&args(&[]), false, || "piped".to_owned()),
        Ok("piped".to_owned())
    );
    assert_eq!(task(&args(&[]), true, unread), Err(BadArgs::NoTask));
    assert_eq!(task(&args(&[" "]), true, unread), Err(BadArgs::EmptyTask));
    assert_eq!(
        task(&args(&[]), false, || "\n".to_owned()),
        Err(BadArgs::EmptyTask)
    );
}

#[tokio::test]
async fn omitting_model_resolves_default_from_catalog() {
    let args = parse(&["--json"]).unwrap();
    let (code, console) = scenario(args, Captured::default(), |mut host, _| async move {
        let (attend, _) = host.expect("host.attend").await;
        host.push(attend, Value::Null);
        let (catalog, _) = host.expect("models.catalog").await;
        host.reply(
            catalog,
            json!({
                "providers": [{
                    "name": "ftai",
                    "displayName": "FtAi",
                    "models": [{ "id": "deepseek-v4-flash", "name": "DeepSeek V4 Flash", "reasoningEfforts": [] }]
                }],
                "defaultSelection": { "providerName": "ftai", "model": "deepseek-v4-flash" }
            }),
        );
        let (create, params) = host.expect("session.create").await;
        assert_eq!(
            params["model"],
            json!({ "provider": "ftai", "model": "deepseek-v4-flash" })
        );
        host.reply(create, Value::Null);
        let started = host
            .subscribed(params["sessionId"].as_str().unwrap())
            .await;
        host.completes(started.follow, "ok");
    })
    .await;
    assert_eq!(code, OK);
    let last = console.records().pop().unwrap();
    assert_eq!(last["provider"], "ftai");
    assert_eq!(last["model"], "deepseek-v4-flash");
    assert_eq!(last["text"], "ok");
}
