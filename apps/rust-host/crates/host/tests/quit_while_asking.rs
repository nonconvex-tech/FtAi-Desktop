//! 模型等提问时宿主或桌面端退出：起真实的宿主，测试扮演客户端与页面，模型换成本机网关。
//!
//! - 正常退出：客户端经生命周期通道要求退出（后台服务只有这一种）；`--standalone` 另有通道断开、拉起它的进程不在了（stdin 结束）。
//!   这一轮当场写下收尾：提问记 `ASK_ABORTED`，`turn/end` 记 interrupted。
//! - 强杀（SIGKILL；宿主不处理 SIGTERM，表现相同）：什么都来不及写，下次打开时补记：提问记结果未知，`turn/end` 同样是
//!   interrupted。
//!
//! 两种情况下目录都还在，都不报目录错误，重开之后都能接着对话。写法是否在 0.12 核对过的范围内由 Agent 核心的用例核对（真实
//! 组合多写的 skills、标题字段不归这里）。
//!
//! 后台服务（不带参数拉起）在桌面端退出时不退出：提问按没有界面处理（没人回答），这一轮照常跑完，重开后看得到结果。被请退出
//! 时先等在跑的这一轮跑完（最多 60 秒），期间界面照常能答。

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use serde_json::{Value, json};

type Socket = tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>;

const ASK: &str = r#"{"questions":[{"id":"color","question":"Which color?"}]}"#;
const MODEL: &str = "gateway-model";

/// 本机网关：对话里有 `ASK_NOW`、还没有工具结果且请求带工具时调用提问工具，其余回一段文字。记下收到的请求。
#[derive(Clone, Default)]
struct Gateway {
    requests: Arc<Mutex<Vec<Value>>>,
}

impl Gateway {
    fn start() -> (String, Gateway) {
        let gateway = Gateway::default();
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let served = gateway.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().map_while(Result::ok) {
                let served = served.clone();
                std::thread::spawn(move || served.serve(stream));
            }
        });
        (url, gateway)
    }

    fn serve(&self, stream: std::net::TcpStream) {
        let mut reader = BufReader::new(stream);
        let mut length = 0;
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                return;
            }
            let lower = line.to_ascii_lowercase();
            if let Some(value) = lower.strip_prefix("content-length:") {
                length = value.trim().parse().unwrap_or(0);
            }
            if line == "\r\n" {
                break;
            }
        }
        let mut body = vec![0; length];
        if reader.read_exact(&mut body).is_err() {
            return;
        }
        let request: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        // 对话里有 `ASK_NOW` 而还没有工具结果：运行环境等排在用户消息之后，不能只看最后一条
        let messages = request["messages"].as_array().cloned().unwrap_or_default();
        let asks = request["tools"].is_array()
            && messages
                .iter()
                .any(|message| message.to_string().contains("ASK_NOW"))
            && !messages.iter().any(|message| message["role"] == "tool");
        self.requests.lock().unwrap().push(request);
        let chunks: Vec<Value> = if asks {
            vec![
                json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "call_q", "function": { "name": "ask_user_question", "arguments": ASK } }] } }] }),
                json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
            ]
        } else {
            vec![
                json!({ "choices": [{ "delta": { "content": "Understood." } }] }),
                json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
            ]
        };
        let mut sse = String::new();
        for chunk in chunks {
            sse.push_str(&format!("data: {chunk}\n\n"));
        }
        sse.push_str("data: [DONE]\n\n");
        let mut stream = reader.into_inner();
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{sse}",
            sse.len()
        );
    }
}

struct Host {
    child: Child,
    stdin: Option<ChildStdin>,
    /// 生命周期通道（扮演主进程）。
    lifecycle: Option<Socket>,
    socket: Socket,
    next_id: u64,
    /// 等应答时读到的推送。
    items: VecDeque<Value>,
}

fn host_command(dir: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_ftai-rust-host"));
    command
        .current_dir(dir)
        .env("FTAI_HOST_HOME", dir.join("host"))
        .env("FTAI_HOME", dir.join("ftai"))
        .env("FTAI_DEV_FILE_CREDENTIALS", "1")
        .env_remove("FTAI_PLUGIN_RUNTIME")
        .env_remove("FTAI_IMPORTER");
    command
}

/// 后台服务的宿主不随测试退出：结束时（包括失败时）按数据目录 `--stop`。
struct Daemon<'a>(&'a Path);

impl Drop for Daemon<'_> {
    fn drop(&mut self) {
        let _ = host_command(self.0).arg("--stop").output();
    }
}

impl Host {
    /// `--standalone` 起宿主。
    fn start(dir: &Path) -> Host {
        Host::spawn(dir, &["--standalone"])
    }

    /// 后台服务：拉起的进程转交 `ready` 后退出，宿主留在后台。
    fn launch(dir: &Path) -> Host {
        Host::spawn(dir, &[])
    }

    fn spawn(dir: &Path, args: &[&str]) -> Host {
        let mut child = host_command(dir)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().unwrap();
        let (sender, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let Ok(message) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if message["type"] != "log" {
                    let _ = sender.send(message);
                }
            }
        });
        let ready = lines.recv_timeout(Duration::from_secs(60)).expect("ready");
        assert_eq!(ready["type"], "ready", "{ready}");
        let url = ready["url"].as_str().unwrap();
        let (lifecycle, _) = tungstenite::connect(url.replacen("/ws?", "/lifecycle?", 1)).unwrap();
        let (socket, _) = tungstenite::connect(url).unwrap();
        if let tungstenite::stream::MaybeTlsStream::Plain(stream) = socket.get_ref() {
            stream
                .set_read_timeout(Some(Duration::from_secs(20)))
                .unwrap();
        }
        Host {
            child,
            stdin,
            lifecycle: Some(lifecycle),
            socket,
            next_id: 1,
            items: VecDeque::new(),
        }
    }

    /// 经生命周期通道请宿主退出。
    fn shutdown(&mut self) {
        let frame = json!({ "type": "shutdown" }).to_string();
        let lifecycle = self.lifecycle.as_mut().unwrap();
        lifecycle.send(tungstenite::Message::text(frame)).unwrap();
    }

    fn send(&mut self, method: &str, params: Value) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        let frame = json!({ "id": id, "method": method, "params": params }).to_string();
        self.socket.send(tungstenite::Message::text(frame)).unwrap();
        id
    }

    fn frame(&mut self) -> Value {
        loop {
            if let tungstenite::Message::Text(text) = self.socket.read().unwrap() {
                return serde_json::from_str(&text).unwrap();
            }
        }
    }

    /// 调用并等应答；其间到达的推送留到 [`Host::item`]。
    fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.send(method, params);
        loop {
            let frame = self.frame();
            if frame["id"] == id && frame.get("item").is_none() {
                assert!(frame.get("error").is_none(), "{method}: {frame}");
                return frame["result"].clone();
            }
            self.items.push_back(frame);
        }
    }

    /// 等到满足条件的推送。
    fn item(&mut self, wanted: impl Fn(&Value) -> bool) -> Value {
        loop {
            let frame = match self.items.pop_front() {
                Some(frame) => frame,
                None => self.frame(),
            };
            if wanted(&frame) {
                return frame;
            }
        }
    }

    fn prompt(&mut self, session: &str, request: &str, text: &str, provider: &str) {
        self.call(
            "session.prompt",
            json!({
                "sessionId": session,
                "requestId": request,
                "texts": [text],
                "setup": { "permissionPreset": "workspace-write", "provider": provider, "model": MODEL },
            }),
        );
    }

    /// 走到模型在等提问：配好网关的路由、建会话、发一条，等问题推到界面。返回路由 id 与界面上这次提问的 id。
    fn ask(&mut self, url: &str, workspace: &Path) -> (String, String) {
        let provider = self.call(
            "providers.save",
            json!({
                "displayName": "Gateway",
                "endpoints": [{ "api": "openai-completions", "baseUrl": url }],
                "apiKey": "sk-test",
                "models": [{ "id": MODEL }],
            }),
        );
        let provider = provider.as_str().unwrap().to_owned();
        self.call(
            "session.create",
            json!({ "sessionId": "session-ask", "cwd": workspace }),
        );
        let watch = self.send("interactions.watch", Value::Null);
        self.prompt("session-ask", "req-1", "ASK_NOW", &provider);
        let question =
            self.item(|frame| frame["id"] == watch && frame["item"]["type"] == "question");
        assert_eq!(question["item"]["callId"], "call_q");
        let id = question["item"]["id"].as_str().unwrap().to_owned();
        (provider, id)
    }
}

/// 磁盘上这个会话的事件。
fn on_disk(home: &Path) -> Vec<Value> {
    let store = ftai_session::SessionStore::new(home);
    let scanned = store
        .scan()
        .into_iter()
        .find(|scanned| {
            store
                .load(&scanned.log)
                .is_ok_and(|loaded| loaded.header.id == "session-ask")
        })
        .expect("session on disk");
    store
        .load(&scanned.log)
        .unwrap()
        .events
        .iter()
        .map(|event| serde_json::from_str(&event.to_line()).unwrap())
        .collect()
}

fn of_kind<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events
        .iter()
        .filter(|event| event["type"] == kind)
        .collect()
}

/// 带工具的请求（这一轮的模型调用，标题生成不带）。
fn model_requests(gateway: &Gateway) -> Vec<Value> {
    let requests = gateway.requests.lock().unwrap();
    let steps = requests
        .iter()
        .filter(|request| request["tools"].is_array());
    steps.cloned().collect()
}

#[derive(Clone, Copy)]
enum Exit {
    ShutdownMessage,
    ChannelClosed,
    StdinClosed,
    Killed,
}

/// 模型在等提问时按 `exit` 退出，核对磁盘上的收尾；重开后看界面拿到的事件，接着对话。
fn quit_while_asking(exit: Exit) {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let home = dir.path().join("host");
    let (url, gateway) = Gateway::start();
    let mut host = Host::start(dir.path());
    let (provider, _) = host.ask(&url, &workspace);
    let asked = model_requests(&gateway).len();
    match exit {
        Exit::ShutdownMessage => host.shutdown(),
        Exit::ChannelClosed => {
            let mut lifecycle = host.lifecycle.take().unwrap();
            lifecycle.close(None).unwrap();
            let _ = lifecycle.flush();
        }
        Exit::StdinClosed => drop(host.stdin.take()),
        Exit::Killed => host.child.kill().unwrap(),
    }
    host.child.wait().unwrap();

    // 退出后这一轮没有再请求模型
    assert_eq!(model_requests(&gateway).len(), asked);
    let events = on_disk(&home);
    let (expected_text, expected_code) = match exit {
        Exit::ShutdownMessage | Exit::ChannelClosed | Exit::StdinClosed => {
            let results = of_kind(&events, "tool/result");
            assert_eq!(results.len(), 1, "{events:?}");
            assert_eq!(results[0]["data"]["error"]["code"], "ASK_ABORTED");
            assert_eq!(
                of_kind(&events, "turn/end")[0]["data"]["reason"],
                json!({ "kind": "interrupted" })
            );
            (
                "Error: ask_user_question was aborted before the user answered",
                "ASK_ABORTED",
            )
        }
        Exit::Killed => {
            assert!(of_kind(&events, "tool/result").is_empty(), "{events:?}");
            assert!(of_kind(&events, "turn/end").is_empty(), "{events:?}");
            (
                "The tool call was interrupted after it was recorded, but no result was durably recorded. Its outcome is unknown. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.",
                "TOOL_OUTCOME_UNKNOWN",
            )
        }
    };

    // 重开：界面看到的这一轮已经闭合，说法与原因相符，没有目录错误
    let mut again = Host::start(dir.path());
    let viewed = again.call("session.events", json!({ "sessionId": "session-ask" }));
    let viewed = viewed.as_array().unwrap();
    assert!(
        !viewed
            .iter()
            .any(|event| event.to_string().contains("directory does not exist"))
    );
    let results = of_kind(viewed, "tool/result");
    assert_eq!(results.len(), 1, "{viewed:?}");
    assert_eq!(results[0]["data"]["error"]["code"], expected_code);
    assert_eq!(
        results[0]["data"]["message"]["content"][0]["text"],
        expected_text
    );
    assert_eq!(
        of_kind(viewed, "turn/end")[0]["data"]["reason"],
        json!({ "kind": "interrupted" })
    );

    // 接着对话：模型拿到的提问结果就是上面那条，这一轮正常结束
    let follow = again.send(
        "session.follow",
        json!({ "sessionId": "session-ask", "afterSeq": -1 }),
    );
    again.prompt("session-ask", "req-2", "Carry on", &provider);
    let ended = again.item(|frame| {
        frame["id"] == follow
            && frame["item"]["event"]["type"] == "turn/end"
            && frame["item"]["event"]["data"]["turn"] != 1
    });
    assert_eq!(
        ended["item"]["event"]["data"]["reason"],
        json!({ "kind": "completed" })
    );
    let requests = model_requests(&gateway);
    assert_eq!(requests.len(), asked + 1);
    let messages = requests.last().unwrap()["messages"].as_array().unwrap();
    assert!(
        messages.contains(
            &json!({ "role": "tool", "content": expected_text, "tool_call_id": "call_q" })
        )
    );
    again.shutdown();
    again.child.wait().unwrap();
}

/// 后台服务：模型在等提问时桌面端退出（生命周期通道与页面都断开），宿主留着。提问按没有界面处理，这一轮照常跑完；
/// 重开后看到的是跑完的这一轮。
#[test]
fn the_desktop_quits_while_the_daemon_finishes_the_turn() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let (url, gateway) = Gateway::start();
    let _daemon = Daemon(dir.path());
    let mut host = Host::launch(dir.path());
    host.ask(&url, &workspace);
    let asked = model_requests(&gateway).len();
    let mut lifecycle = host.lifecycle.take().unwrap();
    lifecycle.close(None).unwrap();
    let _ = lifecycle.flush();
    let _ = host.socket.close(None);
    let _ = host.socket.flush();
    drop(host);

    // 没人回答：模型拿到提问的结果后接着走一步，这一轮正常结束
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while model_requests(&gateway).len() == asked {
        assert!(
            std::time::Instant::now() < deadline,
            "the turn never went on"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    let mut again = Host::launch(dir.path());
    let ended = loop {
        let viewed = again.call("session.events", json!({ "sessionId": "session-ask" }));
        let viewed = viewed.as_array().unwrap().clone();
        if !of_kind(&viewed, "turn/end").is_empty() {
            break viewed;
        }
        assert!(std::time::Instant::now() < deadline, "the turn never ended");
        std::thread::sleep(Duration::from_millis(50));
    };
    let results = of_kind(&ended, "tool/result");
    assert_eq!(results.len(), 1, "{ended:?}");
    assert_eq!(results[0]["data"]["error"]["code"], "NO_PROVIDER");
    assert_eq!(
        of_kind(&ended, "turn/end")[0]["data"]["reason"],
        json!({ "kind": "completed" })
    );
    assert_eq!(model_requests(&gateway).len(), asked + 1);
}

/// 后台服务被请退出（`--stop`；换构建、装更新前同样）时模型在等提问：宿主撤掉登记，先等这一轮跑完。桌面端还连着，界面照常
/// 能答，答了之后这一轮正常结束，宿主随后退出。
#[test]
fn a_daemon_asked_to_exit_lets_the_running_turn_finish() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let (url, gateway) = Gateway::start();
    let _daemon = Daemon(dir.path());
    let mut host = Host::launch(dir.path());
    let (_, question) = host.ask(&url, &workspace);
    let asked = model_requests(&gateway).len();
    let follow = host.send(
        "session.follow",
        json!({ "sessionId": "session-ask", "afterSeq": -1 }),
    );
    let stopping = std::thread::spawn({
        let dir = dir.path().to_owned();
        move || host_command(&dir).arg("--stop").output().unwrap()
    });
    // 宿主开始退出时先撤登记
    let registry = dir.path().join("host/daemon/host.json");
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while registry.exists() {
        assert!(
            std::time::Instant::now() < deadline,
            "the host never began to exit"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    host.call(
        "question.answer",
        json!({ "id": question, "answers": [{ "id": "color", "selected": ["Blue"] }] }),
    );
    let ended =
        host.item(|frame| frame["id"] == follow && frame["item"]["event"]["type"] == "turn/end");
    assert_eq!(
        ended["item"]["event"]["data"]["reason"],
        json!({ "kind": "completed" })
    );
    let stopped = stopping.join().unwrap();
    let stopped = String::from_utf8_lossy(&stopped.stdout);
    assert!(stopped.starts_with("stopped the host"), "{stopped}");
    // 模型拿到的是界面给的回答
    let requests = model_requests(&gateway);
    assert_eq!(requests.len(), asked + 1);
    assert!(requests.last().unwrap().to_string().contains("Blue"));
}

#[test]
fn the_main_process_asks_the_host_to_exit() {
    quit_while_asking(Exit::ShutdownMessage);
}

#[test]
fn the_lifecycle_channel_closes() {
    quit_while_asking(Exit::ChannelClosed);
}

#[test]
fn the_main_process_goes_away() {
    quit_while_asking(Exit::StdinClosed);
}

#[test]
fn the_host_is_killed() {
    quit_while_asking(Exit::Killed);
}
