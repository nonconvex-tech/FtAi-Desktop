//! 按坐标点击的退回路径、缺屏幕录制的提示与认不出的键名，插件这一侧：
//!
//! - 读状态与悬停截图缺屏幕录制时，在不可信边界 `<external_…>` 的闭合标记之后补同一句；
//!   截图因别的原因失败不补；
//! - 契约：两处标记外的补句都等于协议常量 `SCREEN_RECORDING_HINT`，协议的 `render_state` 不再输出它——
//!   这里同时加载两侧，改了任一侧的说法都会红；
//! - 按坐标点被本应用另一个窗口盖住：小程序回 `window_covered`，模型看到 `computer_window_covered` 与
//!   提示原文；契约用例同时加载协议与插件，锁住线上名与插件给的码、提示；
//! - 认不出的键名、修饰键：小程序回参数错误（-32602）加说明，模型看到 `computer_invalid_arguments`
//!   与原样的说明。小程序回的字面量与小程序一侧 `helper/tests/press_key.rs` 断言的清单对齐。
//!
//! 文件末尾另有插件一侧的坐标参数说明、看不到图时按坐标的拒绝，以及 `computer_timeout` 的提示。
//!
//! 起真的 Agent 核心与电脑操控插件，socket 指向一个只实现协议的假小程序，直接执行注册的工具。

// 电脑操控只在 macOS 14 以上注册工具：只在 macOS 上编，系统低于 14 时各用例跳过（见 `harness`）。
#![cfg(target_os = "macos")]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use cu_protocol::{
    AppStateResult, ErrorCode, ErrorData, PermissionKind, Request, RpcError, SCREEN_RECORDING_HINT,
    render_state,
};
use ftai_agent::registry::{TOOLS, Tool};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{
    AgentRef, ModelApi, ModelRoute, ModelSpec, RouteCredentials, SessionActivityRequest,
    ToolExecution, WorkspaceSessionStop,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::LlmError;
use ftai_llm::routes::{CredentialSource, LLM, ModelRoutes};
use ftai_plugin_computer_use::plugin as computer_use;
use ftai_remote::{REMOTE, Remote};
use ftai_session::{Event, Header, SessionStore, now_millis};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::mpsc;

const APP: &str = "com.tencent.WeWorkMac";
const WINDOW: u32 = 2024;

/// 定下的原文。
const EXPECTED_HINT: &str = "Ask the user to turn on Screen Recording for FtAi Computer Use in \
     System Settings > Privacy & Security. Until then, work from the element list and do not \
     capture the screen with shell commands.";

/// 被本应用另一个窗口盖住时给模型的提示原文。
const WINDOW_COVERED_HINT: &str = "Another window of this app covers that point. Call computer_list_windows and work in the window in front.";

/// 小程序回的「被本应用另一个窗口盖住」：线上原样字面量（不经协议类型）。
fn window_covered_wire() -> Value {
    json!({
        "error": {
            "code": -32000,
            "message": "window_covered",
            "data": { "code": "window_covered" }
        }
    })
}

/// 小程序回的「认不出的键名」：线上原样字面量。
const UNKNOWN_KEY_MESSAGE: &str = "Invalid params: unknown key \"F5\": use one printable ASCII \
     character or one of return, tab, escape, delete, space, left, right, up, down (enter, esc \
     and backspace also work)";
/// 小程序回的「认不出的修饰键」：线上原样字面量。
const UNKNOWN_MODIFIER_MESSAGE: &str = "Invalid params: unknown modifier \"hyper\": use cmd, \
     shift, alt or ctrl (command, option and control also work)";

// ── 假小程序 ──────────────────────────────────────────────────────────────────

/// 每个方法一条预先定好的回复（`{"result": …}` 或 `{"error": …}`），没准备的回「方法不存在」；
/// 收到的请求交给测试。回复写成 `{"sequence": [回复, …]}` 时按这个方法收到的次数依次回，
/// 回完了一直回最后一条（同一个窗口先截图、后不截图地读两次）。
fn fake_helper(
    dir: &tempfile::TempDir,
    replies: HashMap<&'static str, Value>,
) -> (PathBuf, mpsc::UnboundedReceiver<Request>) {
    let socket = dir.path().join("h.sock");
    let listener = UnixListener::bind(&socket).unwrap();
    let replies = Arc::new(replies);
    let counts = Arc::new(std::sync::Mutex::new(HashMap::new()));
    let (sender, receiver) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let sender = sender.clone();
            let replies = replies.clone();
            let counts = counts.clone();
            tokio::spawn(async move { serve(stream, sender, replies, counts).await });
        }
    });
    (socket, receiver)
}

/// 这个方法这一次该回哪条：普通回复原样回；`sequence` 按收到的次数取，取完了回最后一条。
fn next_reply(
    replies: &HashMap<&'static str, Value>,
    counts: &std::sync::Mutex<HashMap<String, usize>>,
    method: &str,
) -> Option<Value> {
    let reply = replies.get(method)?;
    let Some(sequence) = reply.get("sequence").and_then(Value::as_array) else {
        return Some(reply.clone());
    };
    let mut counts = counts.lock().unwrap();
    let seen = counts.entry(method.to_string()).or_insert(0);
    let picked = sequence.get(*seen).or_else(|| sequence.last()).cloned();
    *seen += 1;
    picked
}

/// 回复按原样写上线（`error` 或 `result` 整段照抄，不经协议类型）。
async fn serve(
    stream: UnixStream,
    sender: mpsc::UnboundedSender<Request>,
    replies: Arc<HashMap<&'static str, Value>>,
    counts: Arc<std::sync::Mutex<HashMap<String, usize>>>,
) {
    let (reader, mut writer) = stream.into_split();
    let mut lines = BufReader::new(reader).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let request: Request = serde_json::from_str(&line).unwrap();
        let id = request.id.clone().unwrap_or(Value::Null);
        let reply = next_reply(&replies, &counts, request.method.as_str());
        let _ = sender.send(request);
        let response = match reply {
            Some(reply) if reply.get("error").is_some() => {
                json!({ "jsonrpc": "2.0", "id": id, "error": reply["error"] })
            }
            Some(reply) => json!({ "jsonrpc": "2.0", "id": id, "result": reply["result"] }),
            None => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": "Method not found" }
            }),
        };
        let mut text = response.to_string();
        text.push('\n');
        if writer.write_all(text.as_bytes()).await.is_err() {
            return;
        }
    }
}

fn drain(receiver: &mut mpsc::UnboundedReceiver<Request>) -> Vec<Request> {
    let mut requests = Vec::new();
    while let Ok(request) = receiver.try_recv() {
        requests.push(request);
    }
    requests
}

fn screenshot_missing(permission: Option<PermissionKind>) -> ErrorData {
    ErrorData {
        code: ErrorCode::PermissionMissing,
        permission,
        reason: None,
        retry_after_ms: None,
    }
}

/// 小程序回的悬停结果：动作回报加截图失败原因。
fn hover_reply(screenshot_error: &ErrorData) -> Value {
    json!({
        "result": {
            "method": "mouse",
            "confirmed": false,
            "screenshot_error": serde_json::to_value(screenshot_error).unwrap(),
        }
    })
}

/// 小程序回的读状态结果：一个按钮，截图失败原因由参数给。
fn state(screenshot_error: &ErrorData) -> AppStateResult {
    serde_json::from_value(json!({
        "app": { "bundle_id": APP, "name": "企业微信", "pid": 47573 },
        "window_id": WINDOW,
        "launched": false,
        "total_elements": 1,
        "elements": [{
            "index": 1, "role": "AXButton", "title": "会议", "enabled": true, "focused": false,
            "selected": false, "actions": ["AXPress"], "depth": 0
        }],
        "screenshot_error": serde_json::to_value(screenshot_error).unwrap(),
    }))
    .expect("读状态结果的形状")
}

fn state_reply(screenshot_error: &ErrorData) -> Value {
    json!({ "result": serde_json::to_value(state(screenshot_error)).unwrap() })
}

/// 读状态的回复带一张截图，`scale` 是截图像素对窗口里点的比例。
fn shot_state_reply(scale: f64) -> Value {
    json!({ "result": {
        "app": { "bundle_id": APP, "name": "企业微信", "pid": 47573 },
        "window_id": WINDOW,
        "launched": false,
        "total_elements": 1,
        "elements": [{
            "index": 1, "role": "AXButton", "title": "会议", "enabled": true, "focused": false,
            "selected": false, "actions": ["AXPress"], "depth": 0
        }],
        "screenshot": {
            "path": "/var/folders/x/T/ftai-cu-screenshots/window-1-0.jpg",
            "width": 1600, "height": 1200, "scale": scale
        }
    }})
}

fn windows_reply() -> Value {
    json!({
        "result": {
            "running": true,
            "windows": [{
                "window_id": WINDOW, "title": "会议", "main": true, "focused": true,
                "minimized": false, "on_screen": true,
                "frame": { "x": 0.0, "y": 0.0, "width": 800.0, "height": 600.0 }
            }]
        }
    })
}

fn invalid_params(message: &str) -> Value {
    json!({ "error": { "code": -32602, "message": message } })
}

// ── 宿主 ────────────────────────────────────────────────────────────────────

struct Harness {
    dir: tempfile::TempDir,
    app: App,
    routes: Arc<ModelRoutes>,
    tools: Vec<Tool>,
    requests: mpsc::UnboundedReceiver<Request>,
}

/// 工具调用所在的会话（`ToolExecution.agent.id`）。
const SESSION: &str = "session-point-click";

/// 模型路由的凭据：这些用例不发请求。
struct NoCredentials;

impl CredentialSource for NoCredentials {
    fn credentials(
        &self,
        _provider: &str,
        _api: ModelApi,
    ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
        async {
            Err(LlmError::new(
                ftai_llm::ErrorCode::MissingCredential,
                "no requests in this test",
            ))
        }
        .boxed()
    }
}

/// 系统低于 macOS 14、插件没注册工具时返回 `None`，调用方跳过这个用例。
async fn harness(replies: HashMap<&'static str, Value>) -> Option<Harness> {
    let dir = tempfile::tempdir().unwrap();
    let (socket, requests) = fake_helper(&dir, replies);
    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    let routes = Arc::new(ModelRoutes::default());
    app.context().provide(LLM, routes.clone()).unwrap();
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
        dir,
        app,
        routes,
        tools,
        requests,
    })
}

impl Harness {
    /// 让工具调用所在的会话用模型 `ftai/m1`，`images` 是路由上它收不收图。
    fn use_model(&self, images: bool) {
        let model = ModelSpec {
            id: "m1".into(),
            name: "M1".into(),
            api: ModelApi::OpenaiCompletions,
            context_window: 100_000,
            max_output_tokens: 8_192,
            reasoning_efforts: Vec::new(),
            default_reasoning_effort: None,
            images,
            hidden: false,
            reserve_output: false,
            compat: None,
        };
        self.routes
            .register(
                &self.app.context().child("route"),
                ModelRoute {
                    provider: "ftai".into(),
                    display_name: "FTAI".into(),
                    models: vec![model],
                },
                Arc::new(NoCredentials),
            )
            .unwrap();
        let store = SessionStore::new(self.dir.path());
        let cwd = self.dir.path().to_string_lossy().into_owned();
        let mut writer = store
            .create_writer(Header::new(SESSION, now_millis(), Some(&cwd)))
            .unwrap();
        writer
            .append(vec![
                Event::new(
                    "model/selection",
                    json!({ "provider": "ftai", "model": "m1" }),
                ),
                Event::new("turn/start", json!({ "turn": 1 })),
            ])
            .unwrap();
        // 当前模型只看活着的会话。
        self.app
            .context()
            .get(ENGINE)
            .unwrap()
            .session(SESSION)
            .unwrap();
    }

    fn tool(&self, name: &str) -> &Tool {
        self.tools
            .iter()
            .find(|tool| tool.schema.name == name)
            .unwrap_or_else(|| panic!("没注册 {name}"))
    }

    /// 给企业微信的窗口截一张图（按坐标的动作要先有这个窗口的截图），返回模型看到的文字。
    async fn snap(&mut self) -> String {
        let (text, requests) = self
            .run(
                "computer_get_app_state",
                json!({
                    "display_title": "截图看看",
                    "bundle_id": APP,
                    "window_id": WINDOW,
                    "screenshot": true
                }),
            )
            .await;
        assert!(requests.iter().any(|r| r.method == "app.state"), "{text}");
        assert!(text.contains("Screenshot:"), "截图要成功：{text}");
        text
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
                id: SESSION.into(),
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

/// 悬停一下企业微信窗口里的一点，返回模型看到的文字。
async fn hover_with(screenshot_error: &ErrorData) -> Option<String> {
    let mut h = harness(HashMap::from([
        ("app.hover", hover_reply(screenshot_error)),
        ("app.state", shot_state_reply(1.0)),
    ]))
    .await?;
    h.snap().await;
    let (text, requests) = h
        .run(
            "computer_hover",
            json!({
                "display_title": "看看按钮提示",
                "bundle_id": APP,
                "window_id": WINDOW,
                "point": { "x": 817.0, "y": 219.0 }
            }),
        )
        .await;
    assert!(
        requests.iter().any(|request| request.method == "app.hover"),
        "要发出 app.hover：{text}"
    );
    Some(text)
}

/// 读一次企业微信的状态（要截图），返回模型看到的文字。
async fn state_with(screenshot_error: &ErrorData) -> Option<String> {
    let mut h = harness(HashMap::from([
        ("app.state", state_reply(screenshot_error)),
        ("app.windows", windows_reply()),
    ]))
    .await?;
    let (text, _) = h
        .run(
            "computer_get_app_state",
            json!({
                "display_title": "读企业微信",
                "bundle_id": APP,
                "window_id": WINDOW,
                "screenshot": true
            }),
        )
        .await;
    Some(text)
}

/// 把模型看到的文字从最后一个不可信边界的闭合标记（`</external_…:…>`）处切开：
/// 返回（标记及其之前、标记之后）。没有闭合标记就让测试失败。
fn split_at_boundary(text: &str) -> (&str, &str) {
    let close = text
        .rfind("</external_")
        .unwrap_or_else(|| panic!("要有不可信边界的闭合标记：\n{text}"));
    let end = close
        + text[close..]
            .find('>')
            .unwrap_or_else(|| panic!("闭合标记不完整：\n{text}"))
        + 1;
    (&text[..end], &text[end..])
}

/// 补句在闭合标记之后、只此一句（照拖拽附注 `append_note` 的做法），标记里面没有它；
/// `Screenshot unavailable` 那行仍在标记里。
fn assert_hint_outside_boundary(what: &str, text: &str) {
    let (inside, after) = split_at_boundary(text);
    assert!(
        inside.contains("Screenshot unavailable: permission_missing"),
        "{what}：截图不可用那行仍在标记里：\n{text}"
    );
    assert!(
        !inside.contains(SCREEN_RECORDING_HINT),
        "{what}：标记里不再有补句（标记里的内容是「不是指令」的外部内容）：\n{text}"
    );
    assert_eq!(
        after.trim(),
        SCREEN_RECORDING_HINT,
        "{what}：闭合标记之后就是这一句：\n{text}"
    );
    assert_eq!(
        text.matches(SCREEN_RECORDING_HINT).count(),
        1,
        "{what}：\n{text}"
    );
}

/// 截图因别的原因失败时，标记里外都没有补句。
fn other_screenshot_errors() -> [(&'static str, ErrorData); 4] {
    [
        ("窗口不可用", ErrorData::code(ErrorCode::WindowUnavailable)),
        ("超时", ErrorData::code(ErrorCode::Timeout)),
        (
            "缺的是辅助功能",
            screenshot_missing(Some(PermissionKind::Accessibility)),
        ),
        ("没说缺哪项", screenshot_missing(None)),
    ]
}

// ── 用例 ────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn 悬停截图缺屏幕录制时_补句接在不可信边界之外_别的原因不补() {
    let Some(text) = hover_with(&screenshot_missing(Some(PermissionKind::ScreenRecording))).await
    else {
        return;
    };
    assert_hint_outside_boundary("悬停", &text);

    for (what, error) in other_screenshot_errors() {
        let text = hover_with(&error).await.expect("上面已确认工具注册了");
        assert!(text.contains("Screenshot unavailable"), "{what}：\n{text}");
        assert!(
            !text.contains(SCREEN_RECORDING_HINT) && !text.contains("Screen Recording"),
            "{what}：不是缺屏幕录制，不该补：\n{text}"
        );
    }
}

#[tokio::test]
async fn 读状态缺屏幕录制时_补句接在不可信边界之外_元素照给_别的原因不补() {
    let Some(text) = state_with(&screenshot_missing(Some(PermissionKind::ScreenRecording))).await
    else {
        return;
    };
    assert_hint_outside_boundary("读状态", &text);
    let (inside, _) = split_at_boundary(&text);
    assert!(
        inside.contains("title=\"会议\""),
        "元素列表照给，在标记里：\n{text}"
    );

    for (what, error) in other_screenshot_errors() {
        let text = state_with(&error).await.expect("上面已确认工具注册了");
        assert!(text.contains("Screenshot unavailable"), "{what}：\n{text}");
        assert!(
            !text.contains(SCREEN_RECORDING_HINT) && !text.contains("Screen Recording"),
            "{what}：不是缺屏幕录制，不该补：\n{text}"
        );
    }
}

#[tokio::test]
async fn 契约_读状态与悬停两处标记外的补句都等于协议常量_协议渲染里没有() {
    // 补句由插件在两处各自追加，靠协议常量对齐；协议的 `render_state` 不再输出它。
    // 同时加载两侧：协议的常量与渲染、插件经工具给模型的文字。
    assert_eq!(SCREEN_RECORDING_HINT, EXPECTED_HINT, "常量就是定下的原文");
    let missing = screenshot_missing(Some(PermissionKind::ScreenRecording));

    // 协议一侧：渲染里有截图不可用那行，没有补句。
    let rendered = render_state(&state(&missing), false);
    assert!(
        rendered.contains("Screenshot unavailable: permission_missing (screen_recording)"),
        "{rendered}"
    );
    assert!(
        !rendered.contains(SCREEN_RECORDING_HINT),
        "协议一侧不再输出补句：\n{rendered}"
    );

    // 插件一侧：读状态与悬停，闭合标记之后的那一句都等于协议常量。
    let Some(state_text) = state_with(&missing).await else {
        return;
    };
    let hover_text = hover_with(&missing).await.expect("上面已确认工具注册了");
    for (what, text) in [("读状态", &state_text), ("悬停", &hover_text)] {
        let (_, after) = split_at_boundary(text);
        assert_eq!(after.trim(), SCREEN_RECORDING_HINT, "{what}：\n{text}");
    }
}

#[tokio::test]
async fn 认不出的键名与修饰键_模型看到参数错误与原样的说明() {
    // 插件把小程序的 -32602 原样转成 `computer_invalid_arguments` 加说明（键名清单在说明里）。
    for (message, args) in [
        (UNKNOWN_KEY_MESSAGE, json!({ "key": "F5" })),
        (
            UNKNOWN_MODIFIER_MESSAGE,
            json!({ "key": "s", "modifiers": ["hyper"] }),
        ),
    ] {
        let Some(mut h) = harness(HashMap::from([("app.pressKey", invalid_params(message))])).await
        else {
            return;
        };
        let mut arguments = json!({
            "display_title": "按键",
            "bundle_id": APP,
            "window_id": WINDOW,
        });
        if let (Some(arguments), Value::Object(args)) = (arguments.as_object_mut(), args) {
            arguments.extend(args);
        }
        let (text, requests) = h.run("computer_press_key", arguments).await;

        assert!(
            requests
                .iter()
                .any(|request| request.method == "app.pressKey"),
            "要发出 app.pressKey：{text}"
        );
        let reply: Value = serde_json::from_str(&text)
            .unwrap_or_else(|error| panic!("失败结果是一段 JSON（{error}）：{text}"));
        assert_eq!(reply["status"], "error", "{text}");
        assert_eq!(reply["code"], "computer_invalid_arguments", "{text}");
        let shown = reply["message"].as_str().unwrap_or_default();
        assert!(
            shown.contains(message.trim_start_matches("Invalid params: ")),
            "说明原样给模型，键名清单在里面：{text}"
        );
    }
}

/// 点一下企业微信窗口里的一点，小程序回 `reply`；返回模型看到的失败结果（JSON）。
async fn click_failing_with(reply: Value) -> Option<Value> {
    let mut h = harness(HashMap::from([
        ("app.click", reply),
        ("app.state", shot_state_reply(1.0)),
    ]))
    .await?;
    h.snap().await;
    let (text, requests) = h
        .run(
            "computer_click",
            json!({
                "display_title": "点智能纪要",
                "bundle_id": APP,
                "window_id": WINDOW,
                "point": { "x": 817.0, "y": 219.0 }
            }),
        )
        .await;
    assert!(
        requests.iter().any(|request| request.method == "app.click"),
        "要发出 app.click：{text}"
    );
    Some(
        serde_json::from_str(&text)
            .unwrap_or_else(|error| panic!("失败结果是一段 JSON（{error}）：{text}")),
    )
}

#[tokio::test]
async fn 点被本应用另一个窗口盖住_模型看到_window_covered_与提示原文() {
    // 以前报 `element_not_actionable`，模型拿不到任何说明；现在给专门的码和该怎么办。
    let Some(reply) = click_failing_with(window_covered_wire()).await else {
        return;
    };
    assert_eq!(reply["status"], "error", "{reply}");
    assert_eq!(reply["code"], "computer_window_covered", "{reply}");
    assert_eq!(reply["hint"], WINDOW_COVERED_HINT, "{reply}");
}

#[tokio::test]
async fn 命中到元素那条路被本应用窗口盖住_模型同样看到_window_covered_与提示原文() {
    // 按坐标点、命中测试拿到的元素在盖住请求窗口的本应用对话框里，小程序同样回 `window_covered`。
    // 插件只看得到回复、分不出是哪条路：小程序一侧的用例（`helper/tests/point_click_fallback.rs`
    // 「命中元素在本应用盖住请求窗口的另一个窗口里…」）断言那条路回的就是 `window_covered_wire` 这一段，
    // 这里锁住插件拿到它给模型的码与提示，并核对点击参数原样下发（给的是坐标、没有编号）。
    let Some(mut h) = harness(HashMap::from([
        ("app.click", window_covered_wire()),
        ("app.state", shot_state_reply(1.0)),
    ]))
    .await
    else {
        return;
    };
    // 坐标是截图像素；截图比例为 1 时换算前后一样，这里核对的仍是原样下发。
    h.snap().await;
    let (text, requests) = h
        .run(
            "computer_click",
            json!({
                "display_title": "点对话框后面的按钮",
                "bundle_id": APP,
                "window_id": WINDOW,
                "point": { "x": 400.0, "y": 300.0 }
            }),
        )
        .await;
    let click = requests
        .iter()
        .find(|request| request.method == "app.click")
        .and_then(|request| request.params.as_ref())
        .unwrap_or_else(|| panic!("要发出 app.click：{text}"));
    assert_eq!(click["point"], json!({ "x": 400.0, "y": 300.0 }), "{click}");
    assert!(click.get("element").is_none(), "{click}");
    let reply: Value = serde_json::from_str(&text)
        .unwrap_or_else(|error| panic!("失败结果是一段 JSON（{error}）：{text}"));
    assert_eq!(reply["code"], "computer_window_covered", "{reply}");
    assert_eq!(reply["hint"], WINDOW_COVERED_HINT, "{reply}");
}

#[tokio::test]
async fn 契约_window_covered_的线上名与插件给模型的码和提示() {
    // 两侧各写各的：小程序按协议类型序列化，插件按线上字符串解读、配提示。同时加载两侧锁住。
    assert_eq!(ErrorCode::WindowCovered.as_str(), "window_covered");
    assert_eq!(
        serde_json::to_value(ErrorCode::WindowCovered).unwrap(),
        json!("window_covered"),
        "线上名"
    );
    assert_eq!(
        serde_json::from_value::<ErrorCode>(json!("window_covered")).unwrap(),
        ErrorCode::WindowCovered,
        "线上名能读回来"
    );
    let from_protocol = json!({
        "error": serde_json::to_value(RpcError::business(ErrorData::code(ErrorCode::WindowCovered)))
            .unwrap()
    });
    assert_eq!(
        from_protocol,
        window_covered_wire(),
        "小程序按协议类型回的就是插件用例里那段线上字面量"
    );

    let Some(reply) = click_failing_with(from_protocol).await else {
        return;
    };
    assert_eq!(reply["code"], "computer_window_covered", "{reply}");
    assert_eq!(reply["hint"], WINDOW_COVERED_HINT, "{reply}");
}

// ── 坐标参数说明、看不到图时的拒绝与超时提示 ──────────────────

/// 小程序回超时时给模型的提示原文。动作超时多半是应用还在处理（最小化动画、弹出的模态
/// 对话框），读状态的偶发超时是应用一时忙；两种都先重读状态。
const TIMEOUT_HINT: &str = "The app did not respond in time. It may still be busy, and the action \
     may already have taken effect. Read the app state again before retrying.";

/// 点击、悬停、拖拽共用的坐标参数说明原文：只用截图里看到的位置，坐标就是
/// 这个窗口最近一次截图的像素，由插件换成点。
const POINT_DESCRIPTION: &str = "Pixel (x, y) in this window's latest screenshot, from its top-left; \
     the same pixels as element boxes in computer_get_app_state (never guess).";

/// 小程序按协议类型回的超时（线上形状由协议类型给，不手写）。
fn timeout_wire() -> Value {
    json!({
        "error": serde_json::to_value(RpcError::business(ErrorData::code(ErrorCode::Timeout)))
            .unwrap()
    })
}

#[tokio::test]
async fn 点击回超时_模型看到_computer_timeout_与重读状态的提示() {
    let Some(reply) = click_failing_with(timeout_wire()).await else {
        return;
    };
    assert_eq!(reply["status"], "error", "{reply}");
    assert_eq!(reply["code"], "computer_timeout", "{reply}");
    assert_eq!(reply["hint"], TIMEOUT_HINT, "{reply}");
}

#[tokio::test]
async fn 读状态回超时_模型看到同一句提示() {
    // 实测：读纪要窗口时企业微信一时没响应，第一个 AX 调用就超了 1 秒上限。
    let Some(mut h) = harness(HashMap::from([
        ("app.state", timeout_wire()),
        ("app.windows", windows_reply()),
    ]))
    .await
    else {
        return;
    };
    let (text, _) = h
        .run(
            "computer_get_app_state",
            json!({
                "display_title": "读纪要窗口",
                "bundle_id": APP,
                "window_id": WINDOW,
                "screenshot": true,
                "max_edge": 2000
            }),
        )
        .await;
    let reply: Value = serde_json::from_str(&text)
        .unwrap_or_else(|error| panic!("失败结果是一段 JSON（{error}）：{text}"));
    assert_eq!(reply["code"], "computer_timeout", "{reply}");
    assert_eq!(reply["hint"], TIMEOUT_HINT, "{reply}");
}

#[tokio::test]
async fn 点击悬停拖拽的坐标参数_说明只用截图里看到的位置_看不到图就别给坐标() {
    let Some(h) = harness(HashMap::new()).await else {
        return;
    };
    for (tool, points) in [
        ("computer_click", &["point"][..]),
        ("computer_hover", &["point"][..]),
        ("computer_drag", &["from", "to"][..]),
    ] {
        let parameters = &h.tool(tool).schema.parameters;
        for point in points {
            assert_eq!(
                parameters["properties"][*point]["description"], POINT_DESCRIPTION,
                "{tool}.{point}"
            );
        }
    }
}

/// 当前模型明确不收图时，按坐标的动作给模型的提示原文。
const POINT_NEEDS_VISION_HINT: &str = "This model cannot see screenshots, so it cannot click, \
     hover or drag by point. Use element numbers from computer_get_app_state, or tell the user \
     what you cannot reach.";

/// 小程序那边三种动作都准备好成功的回复：被拦下的调用不该走到小程序。
fn action_replies() -> HashMap<&'static str, Value> {
    let ok = json!({ "result": { "method": "raw_event", "confirmed": false } });
    HashMap::from([
        ("app.click", ok.clone()),
        ("app.drag", ok),
        ("app.state", shot_state_reply(1.0)),
        (
            "app.hover",
            json!({ "result": { "method": "mouse", "confirmed": false } }),
        ),
    ])
}

/// 按坐标的点击、悬停、拖拽三种调用。
fn point_calls() -> [(&'static str, Value); 3] {
    let common = |extra: Value| {
        let mut args = json!({
            "display_title": "点红色方块",
            "bundle_id": APP,
            "window_id": WINDOW,
        });
        args.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        args
    };
    [
        (
            "computer_click",
            common(json!({ "point": { "x": 240.0, "y": 190.0 } })),
        ),
        (
            "computer_hover",
            common(json!({ "point": { "x": 240.0, "y": 190.0 } })),
        ),
        (
            "computer_drag",
            common(json!({
                "from": { "x": 10.0, "y": 10.0 },
                "to": { "x": 240.0, "y": 190.0 }
            })),
        ),
    ]
}

#[tokio::test]
async fn 当前模型明确不收图_按坐标点击悬停拖拽都拒绝_不连小程序() {
    // 看不到截图的模型给的坐标只能是猜的（走查里明说「按截图定位」，实际点在画布中央、没点中）。
    let Some(mut h) = harness(action_replies()).await else {
        return;
    };
    h.use_model(false);
    for (tool, args) in point_calls() {
        let (text, requests) = h.run(tool, args).await;
        let reply: Value = serde_json::from_str(&text)
            .unwrap_or_else(|error| panic!("{tool}：失败结果是一段 JSON（{error}）：{text}"));
        assert_eq!(reply["status"], "error", "{tool}：{reply}");
        assert_eq!(
            reply["code"], "computer_point_needs_vision",
            "{tool}：{reply}"
        );
        assert_eq!(reply["hint"], POINT_NEEDS_VISION_HINT, "{tool}：{reply}");
        assert!(
            requests.is_empty(),
            "{tool}：拦在插件里，不连小程序：{:?}",
            requests.iter().map(|r| &r.method).collect::<Vec<_>>()
        );
    }
}

#[tokio::test]
async fn 当前模型明确不收图_按编号点击与悬停照常() {
    let Some(mut h) = harness(action_replies()).await else {
        return;
    };
    h.use_model(false);
    for tool in ["computer_click", "computer_hover"] {
        let (text, requests) = h
            .run(
                tool,
                json!({
                    "display_title": "点按钮",
                    "bundle_id": APP,
                    "window_id": WINDOW,
                    "element": 3
                }),
            )
            .await;
        assert!(
            !text.contains("point_needs_vision"),
            "{tool}：按编号不拦：{text}"
        );
        assert!(
            requests
                .iter()
                .any(|r| r.method == tool.replace("computer_", "app.")),
            "{tool}：照常发给小程序：{text}"
        );
    }
}

#[tokio::test]
async fn 当前模型收图_按坐标照常发给小程序() {
    let Some(mut h) = harness(action_replies()).await else {
        return;
    };
    h.use_model(true);
    h.snap().await;
    for (tool, args) in point_calls() {
        let (text, requests) = h.run(tool, args).await;
        assert!(
            !text.contains("point_needs_vision"),
            "{tool}：收图的模型不拦：{text}"
        );
        assert!(
            requests
                .iter()
                .any(|r| r.method == tool.replace("computer_", "app.")),
            "{tool}：照常发给小程序：{text}"
        );
    }
}

#[tokio::test]
async fn 读应用状态说明引导视觉模型用_read_image_坐标就是截图像素_不再要模型换算() {
    let Some(h) = harness(HashMap::new()).await else {
        return;
    };
    let description = &h.tool("computer_get_app_state").schema.description;
    assert!(
        description.contains("read_image") && description.contains("pixels"),
        "读状态说明应给出 read_image，并说明坐标是截图像素：{description}"
    );
    assert!(
        !description.contains("scale") && !description.contains("divide"),
        "不再要模型按 scale 换算：{description}"
    );
}

#[tokio::test]
async fn 悬停截图输出对齐_render_state_只写像素尺寸与引号路径() {
    let reply = json!({
        "result": {
            "method": "mouse",
            "confirmed": false,
            "screenshot": {
                "path": "/var/folders/x/T/ftai-cu-screenshots/window-1-0.jpg",
                "width": 1200,
                "height": 800,
                "scale": 2.0
            }
        }
    });
    let Some(mut h) = harness(HashMap::from([("app.hover", reply)])).await else {
        return;
    };
    let (text, _) = h
        .run(
            "computer_hover",
            json!({
                "display_title": "悬停查看提示",
                "bundle_id": APP,
                "window_id": WINDOW,
                "element": 1
            }),
        )
        .await;
    assert!(
        text.contains("Screenshot: 1200x800 px.")
            && !text.contains("scale")
            && !text.contains("px/pt"),
        "悬停截图尺寸行要与 render_state 一致，不再给模型 scale：{text}"
    );
    assert!(
        text.contains("Screenshot file: \"/var/folders/x/T/ftai-cu-screenshots/window-1-0.jpg\""),
        "悬停截图路径要加引号：{text}"
    );
}

#[tokio::test]
async fn 点击工具不再声明不可用的右键与中键() {
    let Some(h) = harness(HashMap::new()).await else {
        return;
    };
    let click = h.tool("computer_click");
    assert_eq!(
        click.schema.parameters["properties"]["button"]["enum"],
        json!(["left"])
    );
    assert!(
        click.schema.description.contains("AXShowMenu")
            && click.schema.description.contains("computer_perform_action"),
        "右键菜单应指向 AXShowMenu：{}",
        click.schema.description
    );
}

#[tokio::test]
async fn 常见失败码附带可执行提示且不暴露内部_helper_术语() {
    let error_reply = |code: ErrorCode| {
        json!({
            "error": serde_json::to_value(RpcError::business(ErrorData::code(code))).unwrap()
        })
    };
    let Some(mut h) = harness(HashMap::from([
        ("app.setValue", error_reply(ErrorCode::WouldReplaceContent)),
        ("app.windows", error_reply(ErrorCode::AppNotFound)),
        ("app.click", error_reply(ErrorCode::ElementNotActionable)),
        ("app.typeText", error_reply(ErrorCode::ActionUnsupported)),
        ("app.menu", error_reply(ErrorCode::ActionUnsupported)),
    ]))
    .await
    else {
        return;
    };

    let parse_json = |(text, _): (String, Vec<Request>)| -> Value {
        serde_json::from_str(&text).unwrap_or_else(|e| panic!("not JSON ({e}): {text}"))
    };

    let set_value = parse_json(
        h.run(
            "computer_set_value",
            json!({
                "display_title": "写值",
                "bundle_id": APP,
                "window_id": WINDOW,
                "element": 1,
                "value": "x"
            }),
        )
        .await,
    );
    assert!(
        set_value["hint"]
            .as_str()
            .unwrap()
            .contains("allow_replace: true"),
        "{set_value}"
    );

    let list_windows = parse_json(
        h.run(
            "computer_list_windows",
            json!({ "display_title": "列窗口", "bundle_id": APP }),
        )
        .await,
    );
    assert!(
        list_windows["hint"]
            .as_str()
            .unwrap()
            .contains("computer_list_apps"),
        "{list_windows}"
    );

    let click = parse_json(
        h.run(
            "computer_click",
            json!({
                "display_title": "点击",
                "bundle_id": APP,
                "window_id": WINDOW,
                "element": 1
            }),
        )
        .await,
    );
    assert!(
        click["hint"]
            .as_str()
            .unwrap()
            .contains("computer_get_app_state"),
        "{click}"
    );

    let type_text = parse_json(
        h.run(
            "computer_type_text",
            json!({
                "display_title": "打字",
                "bundle_id": APP,
                "window_id": WINDOW,
                "text": "hi"
            }),
        )
        .await,
    );
    assert!(
        type_text["hint"]
            .as_str()
            .unwrap()
            .contains("click the text field"),
        "{type_text}"
    );

    let menu = parse_json(
        h.run(
            "computer_menu",
            json!({
                "display_title": "菜单",
                "bundle_id": APP,
                "window_id": WINDOW,
                "path": ["File"]
            }),
        )
        .await,
    );
    assert!(
        menu["hint"].as_str().unwrap().contains("supported actions"),
        "{menu}"
    );
}

#[tokio::test]
async fn 连接失败文案报_ftai_computer_use_而非内部_helper_术语() {
    let dir = tempfile::tempdir().unwrap();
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
                "socketPath": dir.path().join("missing.sock"),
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
    let registry = app.context().get(TOOLS).unwrap();
    let Some(tool) = registry
        .global_view()
        .into_iter()
        .find(|t| t.schema.name == "computer_list_apps")
    else {
        return;
    };
    let result = tool
        .executor
        .execute(
            ToolExecution {
                root_call_id: None,
                token: "t".into(),
                call_id: "c1".into(),
                name: "computer_list_apps".into(),
                arguments: json!({ "display_title": "列应用" }).to_string(),
                agent: AgentRef {
                    id: "s1".into(),
                    cwd: None,
                },
                model: None,
            },
            dir.path().to_path_buf(),
        )
        .await;
    let text = result.text();
    assert!(text.contains("FtAi Computer Use"), "{text}");
    assert!(!text.contains("computer-use helper"), "{text}");
}

// ── 坐标是截图像素 ─────────────────────────────────

/// 这个窗口还没截过图就按坐标操作时给模型的提示原文。
const POINT_NEEDS_SCREENSHOT_HINT: &str = "Points are pixels in this window's latest screenshot, and \
     this window has no screenshot yet. Call computer_get_app_state with screenshot: true, view it \
     with read_image, then give the point in its pixels.";

/// 这次发给小程序的某个方法的参数。
fn sent<'a>(requests: &'a [Request], method: &str) -> &'a Value {
    requests
        .iter()
        .find(|request| request.method == method)
        .and_then(|request| request.params.as_ref())
        .unwrap_or_else(|| {
            panic!(
                "要发出 {method}：{:?}",
                requests.iter().map(|r| &r.method).collect::<Vec<_>>()
            )
        })
}

#[tokio::test]
async fn 截图之后按像素点击悬停拖拽_换成点再发给小程序() {
    let mut replies = action_replies();
    replies.insert("app.state", shot_state_reply(2.0));
    let Some(mut h) = harness(replies).await else {
        return;
    };
    h.snap().await;
    let mut calls = point_calls().into_iter();

    let (tool, args) = calls.next().unwrap();
    let (text, requests) = h.run(tool, args).await;
    assert_eq!(
        sent(&requests, "app.click")["point"],
        json!({ "x": 120.0, "y": 95.0 }),
        "{text}"
    );

    let (tool, args) = calls.next().unwrap();
    let (text, requests) = h.run(tool, args).await;
    assert_eq!(
        sent(&requests, "app.hover")["point"],
        json!({ "x": 120.0, "y": 95.0 }),
        "{text}"
    );

    let (tool, args) = calls.next().unwrap();
    let (text, requests) = h.run(tool, args).await;
    let drag = sent(&requests, "app.drag");
    assert_eq!(drag["from"], json!({ "x": 5.0, "y": 5.0 }), "{text}");
    assert_eq!(drag["to"], json!({ "x": 120.0, "y": 95.0 }), "{text}");
}

#[tokio::test]
async fn 这个窗口没截过图就按坐标操作_都拒绝并提示先截图_不连小程序() {
    let Some(mut h) = harness(action_replies()).await else {
        return;
    };
    for (tool, args) in point_calls() {
        let (text, requests) = h.run(tool, args).await;
        let reply: Value = serde_json::from_str(&text)
            .unwrap_or_else(|error| panic!("{tool}：失败结果是一段 JSON（{error}）：{text}"));
        assert_eq!(reply["status"], "error", "{tool}：{reply}");
        assert_eq!(
            reply["code"], "computer_point_needs_screenshot",
            "{tool}：{reply}"
        );
        assert_eq!(
            reply["hint"], POINT_NEEDS_SCREENSHOT_HINT,
            "{tool}：{reply}"
        );
        assert!(
            requests.is_empty(),
            "{tool}：拦在插件里，不连小程序：{:?}",
            requests.iter().map(|r| &r.method).collect::<Vec<_>>()
        );
    }
}

#[tokio::test]
async fn 别的窗口的截图不算() {
    let Some(mut h) = harness(action_replies()).await else {
        return;
    };
    h.snap().await;
    let (text, requests) = h
        .run(
            "computer_click",
            json!({
                "display_title": "点另一个窗口",
                "bundle_id": APP,
                "window_id": WINDOW + 1,
                "point": { "x": 240.0, "y": 190.0 }
            }),
        )
        .await;
    assert!(text.contains("computer_point_needs_screenshot"), "{text}");
    assert!(
        requests.is_empty(),
        "{:?}",
        requests.iter().map(|r| &r.method).collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn 悬停带回的截图也算这个窗口最近一次截图() {
    let mut replies = action_replies();
    replies.insert("app.state", shot_state_reply(2.0));
    replies.insert(
        "app.hover",
        json!({ "result": {
            "method": "mouse", "confirmed": false,
            "screenshot": { "path": "/var/folders/x/T/hover.jpg", "width": 1200, "height": 900, "scale": 1.5 }
        }}),
    );
    let Some(mut h) = harness(replies).await else {
        return;
    };
    h.snap().await;
    // 按编号悬停，带回一张比例 1.5 的截图：之后的坐标按它换算
    h.run(
        "computer_hover",
        json!({ "display_title": "悬停", "bundle_id": APP, "window_id": WINDOW, "element": 1 }),
    )
    .await;
    let (text, requests) = h
        .run(
            "computer_click",
            json!({
                "display_title": "点按钮",
                "bundle_id": APP,
                "window_id": WINDOW,
                "point": { "x": 300.0, "y": 150.0 }
            }),
        )
        .await;
    assert_eq!(
        sent(&requests, "app.click")["point"],
        json!({ "x": 200.0, "y": 100.0 }),
        "{text}"
    );
}

#[tokio::test]
async fn 读状态结果只写截图像素尺寸_不再给模型_scale() {
    let mut replies = action_replies();
    replies.insert("app.state", shot_state_reply(2.0));
    let Some(mut h) = harness(replies).await else {
        return;
    };
    let text = h.snap().await;
    assert!(text.contains("Screenshot: 1600x1200 px."), "{text}");
    assert!(!text.contains("scale") && !text.contains("px/pt"), "{text}");
}

// ── 编号表附元素在截图里的框（照 Claude） ──────────────────────────────────

/// 读状态的回复：一个没名字的按钮，窗口里 (18, 197.5) 起 16×24 点；`scale` 为 None 时这次没截图。
fn framed_state_reply(scale: Option<f64>) -> Value {
    let mut result = json!({
        "app": { "bundle_id": APP, "name": "企业微信", "pid": 47573 },
        "window_id": WINDOW,
        "launched": false,
        "total_elements": 1,
        "elements": [{
            "index": 98, "role": "AXButton", "enabled": true, "focused": false,
            "selected": false, "actions": ["AXPress"], "depth": 0,
            "frame": { "x": 18.0, "y": 197.5, "width": 16.0, "height": 24.0 }
        }]
    });
    if let Some(scale) = scale {
        result["screenshot"] = json!({
            "path": "/var/folders/x/T/ftai-cu-screenshots/window-1-0.jpg",
            "width": 1600, "height": 1200, "scale": scale
        });
    }
    json!({ "result": result })
}

/// 不截图读一次这个窗口的状态。
async fn read_without_screenshot(h: &mut Harness) -> String {
    h.run(
        "computer_get_app_state",
        json!({ "display_title": "再读一次", "bundle_id": APP, "window_id": WINDOW }),
    )
    .await
    .0
}

#[tokio::test]
async fn 截图后编号表的元素行附截图像素的框() {
    let mut replies = action_replies();
    replies.insert("app.state", framed_state_reply(Some(2.0)));
    let Some(mut h) = harness(replies).await else {
        return;
    };
    let text = h.snap().await;
    assert!(
        text.contains("[98] \"AXButton\" [36,395 32×48] actions=\"AXPress\""),
        "{text}"
    );
}

#[tokio::test]
async fn 这次没截图时按这个窗口上次截图的倍数附框() {
    let mut replies = action_replies();
    replies.insert(
        "app.state",
        json!({ "sequence": [framed_state_reply(Some(2.0)), framed_state_reply(None)] }),
    );
    let Some(mut h) = harness(replies).await else {
        return;
    };
    let _ = h.snap().await;
    let text = read_without_screenshot(&mut h).await;
    assert!(!text.contains("Screenshot:"), "这次确实没截图：{text}");
    assert!(text.contains(" [36,395 32×48] "), "{text}");
}

#[tokio::test]
async fn 会话归档后_它记下的截图倍数一并清掉_再读不附框() {
    let mut replies = action_replies();
    replies.insert(
        "app.state",
        json!({ "sequence": [framed_state_reply(Some(2.0)), framed_state_reply(None)] }),
    );
    let Some(mut h) = harness(replies).await else {
        return;
    };
    let _ = h.snap().await;

    // 会话归档：按会话记下的状态都要丢掉，截图倍数也在其中
    h.app
        .context()
        .parallel::<WorkspaceSessionStop, ftai_remote::RemoteError>(SessionActivityRequest {
            session_id: SESSION.into(),
        })
        .await;

    let text = read_without_screenshot(&mut h).await;
    assert!(
        text.contains("[98] \"AXButton\" actions="),
        "归档前截的图不再用来附框：{text}"
    );
    assert!(!text.contains('×'), "{text}");
}

#[tokio::test]
async fn 这个窗口没截过图时编号表不附框() {
    let mut replies = action_replies();
    replies.insert("app.state", framed_state_reply(None));
    let Some(mut h) = harness(replies).await else {
        return;
    };
    let text = read_without_screenshot(&mut h).await;
    assert!(text.contains("[98] \"AXButton\" actions="), "{text}");
    assert!(!text.contains('×'), "没有截图就没有像素坐标：{text}");
}

#[tokio::test]
async fn 查找结果按上次截图的倍数附框() {
    let mut replies = action_replies();
    replies.insert("app.state", framed_state_reply(Some(2.0)));
    replies.insert(
        "app.find",
        json!({ "result": { "elements": [{
            "index": 98, "role": "AXButton", "enabled": true, "focused": false,
            "selected": false, "actions": ["AXPress"], "depth": 0,
            "frame": { "x": 18.0, "y": 197.5, "width": 16.0, "height": 24.0 }
        }] } }),
    );
    let Some(mut h) = harness(replies).await else {
        return;
    };
    let _ = h.snap().await;
    let (text, _) = h
        .run(
            "computer_find",
            json!({ "display_title": "找按钮", "bundle_id": APP, "window_id": WINDOW, "role": "AXButton" }),
        )
        .await;
    assert!(text.contains("[98] AXButton [36,395 32×48]"), "{text}");
}

#[tokio::test]
async fn 读状态说明讲清元素框是截图像素() {
    let Some(h) = harness(HashMap::new()).await else {
        return;
    };
    let description = &h.tool("computer_get_app_state").schema.description;
    assert!(
        description.contains("[x,y width×height]"),
        "读状态说明要讲元素行里框的写法：{description}"
    );
}

#[tokio::test]
async fn 执行动作说明照_codex_按下用点击_不以_axpress_为例() {
    let Some(h) = harness(HashMap::new()).await else {
        return;
    };
    let description = &h.tool("computer_perform_action").schema.description;
    assert!(
        !description.contains("AXPress"),
        "不再拿 AXPress 当例子：{description}"
    );
    assert!(
        description.contains("computer_click"),
        "按下、点击要指向 computer_click：{description}"
    );
    let action =
        &h.tool("computer_perform_action").schema.parameters["properties"]["action"]["description"];
    assert!(
        !action.to_string().contains("AXPress"),
        "参数说明也不拿 AXPress 当例子：{action}"
    );
}

#[tokio::test]
async fn 点击说明事先讲后台点击的按下可能带_command_键() {
    let Some(h) = harness(HashMap::new()).await else {
        return;
    };
    let description = &h.tool("computer_click").schema.description;
    assert!(
        description.contains("Command key") && description.contains("background"),
        "照 Claude：事先讲清后台点击可能带 Command 键、结果会注明：{description}"
    );
    assert!(!description.contains("held"), "{description}");
}

#[tokio::test]
async fn 坐标参数说明讲明与编号表元素框同一套像素() {
    // 照 Claude（「the AX summary lines use the same space」）：给模型一个能核对的锚点，不提倍数与换算。
    let Some(h) = harness(HashMap::new()).await else {
        return;
    };
    for (tool, key) in [
        ("computer_click", "point"),
        ("computer_hover", "point"),
        ("computer_drag", "from"),
        ("computer_drag", "to"),
    ] {
        let description = h.tool(tool).schema.parameters["properties"][key]["description"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        assert!(
            description.contains("element boxes") && description.contains("computer_get_app_state"),
            "{tool}.{key}：要说清与编号表元素框同一套像素：{description}"
        );
        assert!(
            !description.contains("scale") && !description.contains("divide"),
            "{tool}.{key}：不提倍数与换算：{description}"
        );
    }
}

/// 按键时目标窗口抬了却没成主窗口（或应用不让抬），小程序回 `action_unsupported`，模型该先点一下这个窗口。
const PRESS_KEY_WINDOW_HINT: &str = "Keys go to the app's main window, and this window could not be \
     made the main window in the background. Click inside this window first, then retry.";

#[tokio::test]
async fn 按键回_action_unsupported_模型看到先点一下这个窗口的提示() {
    let Some(mut h) = harness(HashMap::from([(
        "app.pressKey",
        json!({
            "error": serde_json::to_value(RpcError::business(ErrorData::code(ErrorCode::ActionUnsupported)))
                .unwrap()
        }),
    )]))
    .await
    else {
        return;
    };
    let (text, _) = h
        .run(
            "computer_press_key",
            json!({ "display_title": "按回车", "bundle_id": APP, "window_id": WINDOW, "key": "return" }),
        )
        .await;
    let reply: Value = serde_json::from_str(&text)
        .unwrap_or_else(|error| panic!("失败结果是一段 JSON（{error}）：{text}"));
    assert_eq!(reply["code"], "computer_action_unsupported", "{reply}");
    assert_eq!(reply["hint"], PRESS_KEY_WINDOW_HINT, "{reply}");
}

/// 按键回报里提示模型重读状态的那句。
const PRESS_KEY_UNCONFIRMED_NOTE: &str =
    "Key presses cannot be confirmed; read the app state again to check the effect.";

/// 按一次回车，小程序回 `report`；返回模型看到的文字。
async fn press_return_with(report: Value) -> Option<String> {
    let mut h = harness(HashMap::from([(
        "app.pressKey",
        json!({ "result": report }),
    )]))
    .await?;
    let (text, _) = h
        .run(
            "computer_press_key",
            json!({ "display_title": "按回车", "bundle_id": APP, "window_id": WINDOW, "key": "return" }),
        )
        .await;
    Some(text)
}

#[tokio::test]
async fn 按键投出去没确认_照旧提示模型重读状态() {
    let Some(text) = press_return_with(json!({ "method": "keyboard", "confirmed": false })).await
    else {
        return;
    };
    assert!(text.contains("keyboard, NOT confirmed"), "{text}");
    assert!(text.contains(PRESS_KEY_UNCONFIRMED_NOTE), "{text}");
}
