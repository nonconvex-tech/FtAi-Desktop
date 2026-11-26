//! 模型打开应用时绕到访达的「应用程序」文件夹。
//!
//! 会话日志里的现场（11-13）：文本编辑没在运行，`computer_list_windows` 回「没有窗口」；
//! `computer_get_app_state` 要求先给窗口号，模型只好猜了个 0，应用其实被启动了，却报
//! `window_unavailable`；bash `open` 又被说明禁掉，模型就去访达里按 Cmd+Shift+G 输应用路径。
//!
//! 这里起真的 Agent 核心与电脑操控插件，socket 指向一个只实现协议的假小程序，
//! 直接执行注册的工具，核对插件发给小程序的参数与模型看到的回复：
//!
//! - `computer_get_app_state` 不给窗口号：照样执行，发给小程序的 `app.state` 不带窗口号
//!   （小程序读主窗口，应用没运行就在后台启动）；
//! - `computer_list_windows` 遇到没在运行的应用：说清没在运行，指向不带窗口号的 `computer_get_app_state`；
//!   在运行但没有窗口时不这么说；
//! - 不给窗口号时截图因最小化失败，仍提示先恢复窗口；
//! - 窗口号失效（`window_unavailable`）时提示重新列窗口。

// 电脑操控只在 macOS 14 以上注册工具：只在 macOS 上编，系统低于 14 时各用例跳过（见 `harness`）。
// 用 `cfg(unix)` 会让 Linux 也编进来，在工具注册那一步整组失败（MR !77 评审）。
#![cfg(target_os = "macos")]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use cu_protocol::{ErrorCode, ErrorData, Request, Response, RpcError};
use ftai_agent::registry::{TOOLS, Tool};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{AgentRef, ToolExecution};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_computer_use::plugin as computer_use;
use ftai_remote::{REMOTE, Remote};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::mpsc;

const EDITOR: &str = "com.apple.TextEdit";
const WINDOW: u32 = 1982;

// ── 假小程序 ──────────────────────────────────────────────────────────────────

/// 每个方法一条预先定好的回复（`{"result": …}` 或 `{"error": …}`）；收到的请求交给测试。
fn fake_helper(
    dir: &tempfile::TempDir,
    replies: HashMap<&'static str, Value>,
) -> (PathBuf, mpsc::UnboundedReceiver<Request>) {
    let socket = dir.path().join("h.sock");
    let listener = UnixListener::bind(&socket).unwrap();
    let replies = Arc::new(replies);
    let (sender, receiver) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let sender = sender.clone();
            let replies = replies.clone();
            tokio::spawn(async move { serve(stream, sender, replies).await });
        }
    });
    (socket, receiver)
}

async fn serve(
    stream: UnixStream,
    sender: mpsc::UnboundedSender<Request>,
    replies: Arc<HashMap<&'static str, Value>>,
) {
    let (reader, mut writer) = stream.into_split();
    let mut lines = BufReader::new(reader).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let request: Request = serde_json::from_str(&line).unwrap();
        let id = request.id.clone().unwrap_or(Value::Null);
        let reply = replies
            .get(request.method.as_str())
            .cloned()
            .unwrap_or_else(|| panic!("假小程序没准备 {} 的回复", request.method));
        let _ = sender.send(request);
        let response = if reply.get("error").is_some() {
            Response::failure(id, serde_json::from_value(reply["error"].clone()).unwrap())
        } else {
            Response::success(id, reply["result"].clone())
        };
        let mut text = serde_json::to_string(&response).unwrap();
        text.push('\n');
        if writer.write_all(text.as_bytes()).await.is_err() {
            return;
        }
    }
}

/// 收齐这次工具调用发给小程序的全部请求（调用已经结束，不会再有新的）。
fn drain(receiver: &mut mpsc::UnboundedReceiver<Request>) -> Vec<Request> {
    let mut requests = Vec::new();
    while let Ok(request) = receiver.try_recv() {
        requests.push(request);
    }
    requests
}

fn business(code: ErrorCode) -> Value {
    json!({ "error": serde_json::to_value(RpcError::business(ErrorData::code(code))).unwrap() })
}

fn windows_reply(windows: Value, running: Option<bool>) -> Value {
    let mut result = json!({ "windows": windows });
    if let Some(running) = running {
        result["running"] = json!(running);
    }
    json!({ "result": result })
}

fn window(minimized: bool) -> Value {
    json!({
        "window_id": WINDOW,
        "title": "未命名",
        "main": true,
        "focused": true,
        "minimized": minimized,
        "on_screen": !minimized,
        "frame": { "x": 0.0, "y": 0.0, "width": 800.0, "height": 600.0 },
    })
}

/// 刚在后台启动的文本编辑：读的是主窗口 1982。
fn state_reply(screenshot_error: Option<ErrorCode>) -> Value {
    let mut result = json!({
        "app": { "bundle_id": EDITOR, "name": "文本编辑", "pid": 47573 },
        "window_id": WINDOW,
        "launched": true,
        "launched_ms": 621,
        "total_elements": 0,
        "elements": [],
    });
    if let Some(code) = screenshot_error {
        result["screenshot_error"] = serde_json::to_value(ErrorData::code(code)).unwrap();
    }
    json!({ "result": result })
}

// ── 宿主 ────────────────────────────────────────────────────────────────────

struct Harness {
    _dir: tempfile::TempDir,
    _app: App,
    tools: Vec<Tool>,
    requests: mpsc::UnboundedReceiver<Request>,
}

/// 系统低于 macOS 14、插件没注册工具时返回 `None`，调用方跳过这个用例。
async fn harness(replies: HashMap<&'static str, Value>) -> Option<Harness> {
    let dir = tempfile::tempdir().unwrap();
    let (socket, requests) = fake_helper(&dir, replies);
    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: dir.path().to_path_buf(),
        agents_home: dir.path().join("agents"),
        default_cwd: dir.path().to_path_buf(),
        http: reqwest::Client::new(),
    }))
    .unwrap();
    app.register(computer_use()).unwrap();
    app.compose(&[
        ("agent", Value::Null),
        (
            "computer-use",
            json!({
                "appPermissionsPath": dir.path().join("computer-use-apps.json"),
                "socketPath": socket,
            }),
        ),
    ])
    .unwrap();
    for plugin in ["agent", "computer-use"] {
        assert_eq!(
            app.settled(plugin).await.unwrap(),
            PluginStatus::Active,
            "{plugin}"
        );
    }
    assert!(app.context().get(ENGINE).is_some());
    let tools = app.context().get(TOOLS).unwrap().global_view();
    if !tools
        .iter()
        .any(|tool| tool.schema.name == "computer_get_app_state")
    {
        eprintln!("跳过：电脑操控只在 macOS 14 以上注册工具");
        return None;
    }
    Some(Harness {
        _dir: dir,
        _app: app,
        tools,
        requests,
    })
}

impl Harness {
    fn tool(&self, name: &str) -> &Tool {
        self.tools
            .iter()
            .find(|tool| tool.schema.name == name)
            .unwrap_or_else(|| panic!("没注册 {name}"))
    }

    /// 执行一次工具，返回模型看到的文本与这次发给小程序的请求。
    async fn run(&mut self, name: &str, arguments: Value) -> (String, Vec<Request>) {
        let exec = ToolExecution {
            root_call_id: None,
            token: "token".into(),
            call_id: format!("call-{name}"),
            name: name.into(),
            arguments: arguments.to_string(),
            agent: AgentRef {
                id: "session-open-app".into(),
                cwd: None,
            },
            model: None,
        };
        let result = tokio::time::timeout(
            Duration::from_secs(10),
            self.tool(name).executor.execute(exec, PathBuf::from("/")),
        )
        .await
        .expect("工具执行超时");
        (result.text(), drain(&mut self.requests))
    }
}

fn methods(requests: &[Request]) -> Vec<&str> {
    requests
        .iter()
        .map(|request| request.method.as_str())
        .collect()
}

fn state_request(requests: &[Request]) -> &Value {
    requests
        .iter()
        .find(|request| request.method == "app.state")
        .and_then(|request| request.params.as_ref())
        .expect("要发出 app.state")
}

// ── 用例 ────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn 读应用状态的窗口号不再必填() {
    let Some(h) = harness(HashMap::new()).await else {
        return;
    };

    let parameters = &h.tool("computer_get_app_state").schema.parameters;

    let required: Vec<&str> = parameters["required"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        !required.contains(&"window_id"),
        "没运行的应用拿不到窗口号，必填就等于不让模型启动它：{required:?}"
    );
    assert!(
        parameters["properties"]["window_id"].is_object(),
        "窗口号仍然可以给"
    );
}

#[tokio::test]
async fn 不给窗口号读应用状态_照样执行且不向小程序传窗口号() {
    let Some(mut h) = harness(HashMap::from([
        (
            "app.windows",
            windows_reply(json!([window(false)]), Some(true)),
        ),
        ("app.state", state_reply(None)),
    ]))
    .await
    else {
        return;
    };

    let (text, requests) = h
        .run(
            "computer_get_app_state",
            json!({ "display_title": "打开文本编辑", "bundle_id": EDITOR }),
        )
        .await;

    let params = state_request(&requests);
    assert_eq!(params["bundle_id"], EDITOR);
    assert!(
        params.get("window_id").is_none(),
        "不给窗口号时由小程序读主窗口：{params}"
    );
    assert!(
        text.contains(&format!("window {WINDOW}")),
        "回报要带上实际读的窗口号，模型后面的动作要用它：{text}"
    );
    assert!(
        !text.contains("invalid_arguments"),
        "不能报参数不对：{text}"
    );
}

#[tokio::test]
async fn 给了窗口号读应用状态_照旧传给小程序() {
    let Some(mut h) = harness(HashMap::from([
        (
            "app.windows",
            windows_reply(json!([window(false)]), Some(true)),
        ),
        ("app.state", state_reply(None)),
    ]))
    .await
    else {
        return;
    };

    let (_, requests) = h
        .run(
            "computer_get_app_state",
            json!({ "display_title": "读文本编辑", "bundle_id": EDITOR, "window_id": WINDOW }),
        )
        .await;

    assert_eq!(state_request(&requests)["window_id"], WINDOW);
}

#[tokio::test]
async fn 不给窗口号时截图因最小化失败_仍提示先恢复窗口() {
    let Some(mut h) = harness(HashMap::from([
        (
            "app.windows",
            windows_reply(json!([window(true)]), Some(true)),
        ),
        ("app.state", state_reply(Some(ErrorCode::WindowUnavailable))),
    ]))
    .await
    else {
        return;
    };

    let (text, requests) = h
        .run(
            "computer_get_app_state",
            json!({ "display_title": "读文本编辑", "bundle_id": EDITOR, "screenshot": true }),
        )
        .await;

    assert!(
        methods(&requests).contains(&"app.windows"),
        "要查一次窗口是否最小化：{:?}",
        methods(&requests)
    );
    assert!(
        text.contains("minimized"),
        "按实际读的窗口查最小化，提示先恢复：{text}"
    );
}

#[tokio::test]
async fn 没在运行的应用列窗口_说明没在运行并指向不带窗口号的读状态() {
    let Some(mut h) = harness(HashMap::from([(
        "app.windows",
        windows_reply(json!([]), Some(false)),
    )]))
    .await
    else {
        return;
    };

    let (text, _) = h
        .run(
            "computer_list_windows",
            json!({ "display_title": "查看文本编辑窗口", "bundle_id": EDITOR }),
        )
        .await;

    assert!(text.contains("not running"), "要说清没在运行：{text}");
    assert!(
        text.contains("computer_get_app_state") && text.contains("without window_id"),
        "要告诉模型用不带窗口号的 computer_get_app_state 启动它：{text}"
    );
}

#[tokio::test]
async fn 在运行但没有窗口时列窗口_不让模型去启动() {
    for running in [Some(true), None] {
        let Some(mut h) = harness(HashMap::from([(
            "app.windows",
            windows_reply(json!([]), running),
        )]))
        .await
        else {
            return;
        };

        let (text, _) = h
            .run(
                "computer_list_windows",
                json!({ "display_title": "查看文本编辑窗口", "bundle_id": EDITOR }),
            )
            .await;

        assert!(
            !text.contains("not running") && !text.contains("without window_id"),
            "running={running:?}：在运行的应用启动它也变不出窗口，不能这么提示：{text}"
        );
    }
}

#[tokio::test]
async fn 窗口号失效时提示重新列窗口() {
    let Some(mut h) = harness(HashMap::from([
        (
            "app.windows",
            windows_reply(json!([window(false)]), Some(true)),
        ),
        ("app.state", business(ErrorCode::WindowUnavailable)),
    ]))
    .await
    else {
        return;
    };

    let (text, _) = h
        .run(
            "computer_get_app_state",
            json!({ "display_title": "读文本编辑", "bundle_id": EDITOR, "window_id": 0 }),
        )
        .await;

    assert!(text.contains("window_unavailable"), "{text}");
    assert!(
        text.contains("computer_list_windows"),
        "猜错或过期的窗口号要提示重新列窗口，别让模型去别处找：{text}"
    );
}

#[tokio::test]
async fn 带窗口号列窗口时窗口号不对_说清是这个窗口号没找到_不说应用没有窗口() {
    // MR !77 评审：插件按 window_id 把列表过滤空了，再按「空列表 + 在运行」回报成「在运行但没有窗口」，
    // 工具说明又让模型这时请用户开窗——其实应用有窗口，只是窗口号猜错或过期了。
    let Some(mut h) = harness(HashMap::from([(
        "app.windows",
        windows_reply(json!([window(false)]), Some(true)),
    )]))
    .await
    else {
        return;
    };

    let (text, _) = h
        .run(
            "computer_list_windows",
            json!({ "display_title": "查看文本编辑窗口", "bundle_id": EDITOR, "window_id": 0 }),
        )
        .await;

    assert!(
        !text.contains("has no open window"),
        "应用有窗口，不能说它没有窗口：{text}"
    );
    assert!(
        text.contains("No window 0") && text.contains("without window_id"),
        "要说清是窗口号 0 没找到，并让模型不带窗口号重列：{text}"
    );
}

#[tokio::test]
async fn screenshot_给_false_时不向小程序请求截图() {
    let Some(mut h) = harness(HashMap::from([
        (
            "app.windows",
            windows_reply(json!([window(false)]), Some(true)),
        ),
        ("app.state", state_reply(None)),
    ]))
    .await
    else {
        return;
    };

    let (_, requests_false) = h
        .run(
            "computer_get_app_state",
            json!({
                "display_title": "只读状态不截图",
                "bundle_id": EDITOR,
                "window_id": WINDOW,
                "screenshot": false,
                "max_edge": 1024
            }),
        )
        .await;
    assert!(
        state_request(&requests_false).get("screenshot").is_none(),
        "screenshot: false 不能触发截图请求：{}",
        state_request(&requests_false)
    );

    let (_, requests_true) = h
        .run(
            "computer_get_app_state",
            json!({
                "display_title": "读状态并截图",
                "bundle_id": EDITOR,
                "window_id": WINDOW,
                "screenshot": true,
                "max_edge": 1024
            }),
        )
        .await;
    assert_eq!(
        state_request(&requests_true)["screenshot"]["max_edge"],
        1024,
        "screenshot: true 照常传截图参数：{}",
        state_request(&requests_true)
    );
}
