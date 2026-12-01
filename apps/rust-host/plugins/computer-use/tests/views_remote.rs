//! 画中画：电脑操控插件的三个远程方法（`views`、`frames`、`focusWindow`）、按动作驱动真实光标、光标开关。
//!
//! 起真的 Agent 核心与电脑操控插件，socket 指向一个只实现协议的假小程序（记下收到的每个请求）；工具直接经执行器调用
//! （授权在 `tools/pre-execute`，这里不经过）；界面一侧经宿主协议的客户端订阅推送、发调用。
//!
//! 场景：「agent 本轮第一次操控某个应用」「同一轮里操控了同一应用的两个窗口」「『打开』面板关掉」
//! 「点画中画的画面」「本轮结束」「本轮不是以完成结束（照 Codex，卡片直接消失）」「定时任务等无人值守的轮次」「另一个对话正占用着电脑」「设置页关掉『在屏幕上显示
//! 操控光标』」「小程序没有屏幕录制权限，或取流失败」「模型这边」，以及第四节「卡片」「真实屏幕上的光标」「动作回报的
//! 落点」「设置开关」与第五节的远程方法。

// 电脑操控只在 macOS 14 以上注册工具：只在 macOS 上编，系统低于 14 时各用例跳过（同 `occupancy_turn_end.rs`）。
#![cfg(target_os = "macos")]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cu_protocol::{ActionReport, Request, Response, RpcError, render_action};
use ftai_agent::registry::{TOOLS, Tool};
use ftai_agent::remote::EngineConfig;
use ftai_ext::{AgentRef, SessionEventNotice, SessionEventPoint, ToolExecution};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_computer_use::plugin as computer_use;
use ftai_remote::{REMOTE, Remote, serve_connection};
use ftai_session::{Event, Header, SessionStore, now_millis};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::mpsc;

const TEXTEDIT: &str = "com.apple.TextEdit";
/// 第二个应用（文本编辑整个退出时，模型的下一步动作落在它上面）。
const NOTES: &str = "com.apple.Notes";
const NOTES_WINDOW: u32 = 21;
/// 假小程序回的图标（PNG 文件头的 base64）。
const ICON_PNG: &str = "iVBORw0KGgo=";
const DOC: u32 = 11;
const PANEL: u32 = 12;
/// 等宿主答复、推送的上限。新方法还是空壳或没注册时，靠它及时变红而不是挂住。
const WAIT: Duration = Duration::from_secs(5);
/// 断言「没有推送」时等多久。
const QUIET: Duration = Duration::from_millis(300);

// ── 假小程序：记下每个请求；`view.stream` 一直推帧 ────────────────────────────

#[derive(Clone, Default)]
struct FakeHelper {
    /// 收到的请求，按顺序：(方法名, 参数)。
    requests: Arc<Mutex<Vec<(String, Value)>>>,
    /// 取流时回缺屏幕录制权限。
    deny_stream: Arc<AtomicBool>,
    /// 推帧时发现客户端断开了几路。
    streams_dropped: Arc<AtomicUsize>,
    /// 文本编辑此刻开着的窗口（`app.windows` 按它回）；`None` 表示两个都开着。
    open: Arc<Mutex<Option<Vec<u32>>>>,
    /// 取图标时回 `app_not_found`。
    icon_fails: Arc<AtomicBool>,
    /// 推了两帧之后小程序崩溃（不推结束行就断开连接）。
    crash_stream: Arc<AtomicBool>,
    /// 推了两帧之后窗口被拖成这个像素尺寸：再推一行解码配置。
    resize_stream: Arc<Mutex<Option<(u32, u32)>>>,
    /// 文本编辑整个退出了：对它的 `app.windows` 回 `app_not_found`，盯它窗口的 `view.watch` 推结束行。
    textedit_quit: Arc<AtomicBool>,
    /// 对文本编辑的 `app.windows` 回 `timeout`（查窗口的别的错误）。
    windows_timeout: Arc<AtomicBool>,
    /// 对文本编辑的 `app.windows` 回一份读不懂的结果。
    windows_malformed: Arc<AtomicBool>,
    /// 对文本编辑的 `app.windows` 晚这么久才回（后台任务卡在慢回复上）。
    windows_delay: Arc<Mutex<Option<Duration>>>,
    /// 文档窗口的尺寸（单位点，`app.windows` 按它回）；`None` 为 800×600（2 倍屏上与取流的像素尺寸不同）。
    doc_size: Arc<Mutex<Option<(f64, f64)>>>,
    /// 取流第一行解码配置的像素尺寸；`None` 为 800×600。
    stream_size: Arc<Mutex<Option<(u32, u32)>>>,
    /// 点击回报的落点（窗口内坐标，单位点）；`None` 为 (400, 150)。
    click_landing: Arc<Mutex<Option<(f64, f64)>>>,
    /// 关掉了的窗口（`close`）：盯着它们的 `view.watch`、在给它们取流的 `view.stream` 都推结束行。
    closed: Arc<Mutex<Vec<u32>>>,
    /// 此刻正被盯着的窗口（每条 `view.watch` 连接一个，按开始的先后）。
    watching: Arc<Mutex<Vec<u32>>>,
}

impl FakeHelper {
    fn requests(&self) -> Vec<(String, Value)> {
        self.requests.lock().unwrap().clone()
    }

    /// 这个窗口关掉了（用户手动关的，或模型的动作关的，真实小程序分不出也不必分）：之后 `app.windows` 不再列出它，
    /// 盯着它的 `view.watch`、给它取流的 `view.stream` 都推结束行。
    fn close(&self, window_id: u32) {
        let mut open = self.open.lock().unwrap();
        let windows = open.get_or_insert_with(|| vec![DOC, PANEL]);
        windows.retain(|id| *id != window_id);
        self.closed.lock().unwrap().push(window_id);
    }

    fn is_closed(&self, window_id: u32) -> bool {
        self.closed.lock().unwrap().contains(&window_id)
    }

    fn watching(&self) -> Vec<u32> {
        self.watching.lock().unwrap().clone()
    }

    fn calls(&self, method: &str) -> Vec<Value> {
        self.requests()
            .into_iter()
            .filter(|(name, _)| name == method)
            .map(|(_, params)| params)
            .collect()
    }
}

fn fake_helper(dir: &tempfile::TempDir, helper: FakeHelper) -> PathBuf {
    let socket = dir.path().join("h.sock");
    let listener = UnixListener::bind(&socket).unwrap();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(serve(stream, helper.clone()));
        }
    });
    socket
}

async fn write(writer: &mut tokio::net::unix::OwnedWriteHalf, response: Response) -> bool {
    let mut text = serde_json::to_string(&response).unwrap();
    text.push('\n');
    writer.write_all(text.as_bytes()).await.is_ok()
}

fn window(window_id: u32, width: f64, height: f64, main: bool) -> Value {
    json!({
        "window_id": window_id,
        "title": format!("窗口 {window_id}"),
        "main": main,
        "focused": main,
        "minimized": false,
        "on_screen": true,
        "frame": { "x": 0.0, "y": 0.0, "width": width, "height": height },
    })
}

async fn serve(stream: UnixStream, helper: FakeHelper) {
    let (reader, mut writer) = stream.into_split();
    let mut lines = BufReader::new(reader).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let request: Request = serde_json::from_str(&line).unwrap();
        let id = request.id.clone().unwrap_or(Value::Null);
        let params = request.params.clone().unwrap_or(Value::Null);
        helper
            .requests
            .lock()
            .unwrap()
            .push((request.method.clone(), params.clone()));
        let result = match request.method.as_str() {
            "apps.list" => json!({ "apps": [
                { "bundle_id": TEXTEDIT, "name": "文本编辑", "running": true, "pid": 501 },
            ] }),
            "app.windows" if params["bundle_id"] == NOTES => json!({
                "windows": [window(NOTES_WINDOW, 800.0, 600.0, true)],
                "running": true,
            }),
            "app.windows" if helper.windows_malformed.load(Ordering::SeqCst) => {
                json!({ "windows": "读不懂" })
            }
            "app.windows"
                if helper.textedit_quit.load(Ordering::SeqCst)
                    || helper.windows_timeout.load(Ordering::SeqCst) =>
            {
                let code = if helper.textedit_quit.load(Ordering::SeqCst) {
                    cu_protocol::ErrorCode::AppNotFound
                } else {
                    cu_protocol::ErrorCode::Timeout
                };
                let reply =
                    Response::failure(id, RpcError::business(cu_protocol::ErrorData::code(code)));
                if !write(&mut writer, reply).await {
                    return;
                }
                continue;
            }
            "app.windows" => {
                // 先取出值再 await：锁不能跨 await 持有。
                let delay = *helper.windows_delay.lock().unwrap();
                if let Some(delay) = delay {
                    tokio::time::sleep(delay).await;
                }
                let (doc_width, doc_height) =
                    helper.doc_size.lock().unwrap().unwrap_or((800.0, 600.0));
                let open = helper
                    .open
                    .lock()
                    .unwrap()
                    .clone()
                    .unwrap_or(vec![DOC, PANEL]);
                let windows: Vec<Value> = [
                    window(DOC, doc_width, doc_height, true),
                    window(PANEL, 600.0, 400.0, false),
                ]
                .into_iter()
                .filter(|window| open.contains(&(window["window_id"].as_u64().unwrap() as u32)))
                .collect();
                json!({ "windows": windows, "running": true })
            }
            "app.icon" => {
                if helper.icon_fails.load(Ordering::SeqCst) {
                    let reply = Response::failure(
                        id,
                        RpcError::business(cu_protocol::ErrorData::code(
                            cu_protocol::ErrorCode::AppNotFound,
                        )),
                    );
                    if !write(&mut writer, reply).await {
                        return;
                    }
                    continue;
                }
                json!({ "png": ICON_PNG })
            }
            "app.state" if params["bundle_id"] == NOTES => json!({
                "app": { "bundle_id": NOTES, "name": "备忘录", "pid": 777 },
                "window_id": NOTES_WINDOW,
                "launched": false,
                "total_elements": 0,
                "elements": [],
            }),
            "app.state" => {
                let mut state = json!({
                    "app": { "bundle_id": TEXTEDIT, "name": "文本编辑", "pid": 501 },
                    "window_id": params["window_id"].as_u64().unwrap_or(DOC as u64),
                    "launched": false,
                    "total_elements": 0,
                    "elements": [],
                });
                // 要了截图就回一张比例为 1 的（坐标按它从像素换成点，比例 1 时不变）。
                if !params["screenshot"].is_null() {
                    state["screenshot"] = json!({
                        "path": "/tmp/ftai-cu-test.jpg", "width": 800, "height": 600, "scale": 1.0
                    });
                }
                state
            }
            "app.click" => {
                let (x, y) = helper
                    .click_landing
                    .lock()
                    .unwrap()
                    .unwrap_or((400.0, 150.0));
                json!({
                    "method": "ax_action",
                    "confirmed": true,
                    "press_carried_command": false,
                    "menu_closed": false,
                    "landing": { "x": x, "y": y },
                })
            }
            // 悬停、拖拽、滚动带落点；打字、按键没有。
            "app.hover" => json!({
                "method": "mouse", "confirmed": true, "press_carried_command": false, "menu_closed": false,
                "landing": { "x": 200.0, "y": 300.0 },
            }),
            "app.drag" => json!({
                "method": "mouse", "confirmed": true, "press_carried_command": false, "menu_closed": false,
                "landing": { "x": 600.0, "y": 450.0 },
            }),
            "app.scroll" => json!({
                "method": "raw_event", "confirmed": false, "press_carried_command": false, "menu_closed": false,
                "landing": { "x": 400.0, "y": 300.0 },
            }),
            "app.typeText" | "app.pressKey" => json!({
                "method": "keyboard", "confirmed": true, "press_carried_command": false, "menu_closed": false,
            }),
            "cursor.show" | "cursor.hide" | "app.focus" => json!({}),
            "view.stream" => {
                stream_frames(&mut writer, id, &params, &helper).await;
                return;
            }
            "view.watch" => {
                watch_window(&mut writer, &mut lines, id, &params, &helper).await;
                return;
            }
            other => {
                let reply = Response::failure(id, RpcError::method_not_found(other));
                if !write(&mut writer, reply).await {
                    return;
                }
                continue;
            }
        };
        if !write(&mut writer, Response::success(id, result)).await {
            return;
        }
    }
}

/// 第一行解码配置，之后每 10 毫秒一帧；窗口关掉时推结束行；客户端断开时记一笔。
async fn stream_frames(
    writer: &mut tokio::net::unix::OwnedWriteHalf,
    id: Value,
    params: &Value,
    helper: &FakeHelper,
) {
    let window_id = params["window_id"].as_u64().unwrap() as u32;
    if helper.deny_stream.load(Ordering::SeqCst) {
        let error = RpcError::business(cu_protocol::ErrorData {
            permission: Some(cu_protocol::PermissionKind::ScreenRecording),
            ..cu_protocol::ErrorData::code(cu_protocol::ErrorCode::PermissionMissing)
        });
        let _ = write(writer, Response::failure(id, error)).await;
        return;
    }
    // 真实小程序固定出 Annex B，解码配置里没有 `description`。
    let (width, height) = helper.stream_size.lock().unwrap().unwrap_or((800, 600));
    let config = json!({ "codec": "avc1.640028", "width": width, "height": height });
    if !write(writer, Response::success(id.clone(), config)).await {
        helper.streams_dropped.fetch_add(1, Ordering::SeqCst);
        return;
    }
    let mut n: u64 = 0;
    loop {
        if helper.is_closed(window_id) {
            let _ = write(
                writer,
                Response::success(id.clone(), json!({ "end": "window_closed" })),
            )
            .await;
            return;
        }
        if n == 2 && helper.crash_stream.load(Ordering::SeqCst) {
            // 小程序崩溃：连接直接断开，没有结束行。
            return;
        }
        // 先取出值再 await：锁不能跨 await 持有（假小程序跑在 tokio 的多线程任务里）。
        let resized = *helper.resize_stream.lock().unwrap();
        if n == 2
            && let Some((width, height)) = resized
        {
            let config = json!({ "codec": "avc1.640028", "width": width, "height": height });
            if !write(writer, Response::success(id.clone(), config)).await {
                return;
            }
        }
        let frame = json!({ "data": format!("ZnJhbWU{n}"), "key": n == 0, "ts": n * 33_333 });
        if !write(writer, Response::success(id.clone(), frame)).await {
            helper.streams_dropped.fetch_add(1, Ordering::SeqCst);
            return;
        }
        n += 1;
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// `view.watch`：窗口关掉（`close`）、文本编辑整个退出时推一行结束行再关连接；插件先断开就不再盯。
async fn watch_window(
    writer: &mut tokio::net::unix::OwnedWriteHalf,
    lines: &mut tokio::io::Lines<BufReader<tokio::net::unix::OwnedReadHalf>>,
    id: Value,
    params: &Value,
    helper: &FakeHelper,
) {
    let window_id = params["window_id"].as_u64().unwrap() as u32;
    let quits_with_textedit = params["bundle_id"] == TEXTEDIT;
    helper.watching.lock().unwrap().push(window_id);
    let stop_watching = || {
        let mut watching = helper.watching.lock().unwrap();
        if let Some(index) = watching.iter().position(|id| *id == window_id) {
            watching.remove(index);
        }
    };
    loop {
        if helper.is_closed(window_id)
            || (quits_with_textedit && helper.textedit_quit.load(Ordering::SeqCst))
        {
            let _ = write(
                writer,
                Response::success(id, json!({ "end": "window_closed" })),
            )
            .await;
            stop_watching();
            return;
        }
        tokio::select! {
            line = lines.next_line() => {
                if !matches!(line, Ok(Some(_))) {
                    // 读到 EOF：插件断开了这一路。
                    stop_watching();
                    return;
                }
            }
            () = tokio::time::sleep(Duration::from_millis(10)) => {}
        }
    }
}

// ── 宿主 ────────────────────────────────────────────────────────────────────

struct Harness {
    dir: tempfile::TempDir,
    app: App,
    tools: Vec<Tool>,
    client: Client,
    helper: FakeHelper,
}

/// 系统低于 macOS 14、插件没注册工具时返回 `None`，调用方跳过这个用例。
async fn harness() -> Option<Harness> {
    let dir = tempfile::tempdir().unwrap();
    let helper = FakeHelper::default();
    let socket = fake_helper(&dir, helper.clone());
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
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
    let tools = app.context().get(TOOLS).unwrap().global_view();
    if !tools
        .iter()
        .any(|tool| tool.schema.name == "computer_get_app_state")
    {
        eprintln!("跳过：电脑操控只在 macOS 14 以上注册工具");
        return None;
    }
    Some(Harness {
        client: Client::connect(remote),
        dir,
        app,
        tools,
        helper,
    })
}

impl Harness {
    /// 按 v4 格式写一个会话：会话头 + 给定的事件。
    fn session(&self, id: &str, events: Vec<Event>) {
        let store = SessionStore::new(self.dir.path());
        let cwd = self.dir.path().to_string_lossy().into_owned();
        let mut writer = store
            .create_writer(Header::new(id, now_millis(), Some(&cwd)))
            .unwrap();
        writer.append(events).unwrap();
    }

    /// 以某个会话的身份调一个工具，交回模型看到的文本。
    async fn tool(&self, session: &str, name: &str, arguments: Value) -> String {
        let tool = self
            .tools
            .iter()
            .find(|tool| tool.schema.name == name)
            .unwrap_or_else(|| panic!("没有工具 {name}"));
        let mut arguments = arguments;
        arguments["display_title"] = json!("画中画测试");
        let exec = ToolExecution {
            root_call_id: None,
            token: "token".into(),
            call_id: format!("call-{session}-{name}-{}", now_millis()),
            name: name.into(),
            arguments: arguments.to_string(),
            agent: AgentRef {
                id: session.into(),
                cwd: None,
            },
            model: None,
        };
        tokio::time::timeout(WAIT, tool.executor.execute(exec, PathBuf::from("/")))
            .await
            .expect("工具执行超时")
            .text()
    }

    /// 读一次状态，带截图：按坐标的动作要先有这个窗口的截图（假小程序回的截图比例为 1）。
    async fn read_state(&self, session: &str, window_id: u32) -> String {
        self.tool(
            session,
            "computer_get_app_state",
            json!({ "bundle_id": TEXTEDIT, "window_id": window_id, "screenshot": true }),
        )
        .await
    }

    /// 点一下（按编号）。卡片光标取假小程序回报的落点，与点击用编号还是坐标无关。
    async fn click(&self, session: &str, window_id: u32) -> String {
        self.tool(
            session,
            "computer_click",
            json!({ "bundle_id": TEXTEDIT, "window_id": window_id, "element": 1 }),
        )
        .await
    }

    /// 以会话的身份对文本编辑的窗口调一个动作工具（参数里补上包名与窗口号）。
    async fn act(&self, session: &str, name: &str, window_id: u32, extra: Value) -> String {
        let mut arguments = json!({ "bundle_id": TEXTEDIT, "window_id": window_id });
        if let (Some(arguments), Value::Object(extra)) = (arguments.as_object_mut(), extra) {
            arguments.extend(extra);
        }
        self.tool(session, name, arguments).await
    }

    /// 引擎记下一条 `turn/start` 时发的 `session/event`。
    async fn turn_started(&self, session: &str, turn: u64) {
        self.app
            .context()
            .emit::<SessionEventPoint>(SessionEventNotice {
                session_id: session.into(),
                event: json!({ "type": "turn/start", "data": { "turn": turn } }),
            })
            .await;
    }

    /// 引擎记下一条 `turn/end` 时发的 `session/event`。
    async fn turn_ended(&self, session: &str, turn: u64) {
        self.app
            .context()
            .emit::<SessionEventPoint>(SessionEventNotice {
                session_id: session.into(),
                event: json!({ "type": "turn/end", "data": { "turn": turn, "reason": { "kind": "completed" } } }),
            })
            .await;
    }

    /// 同 [`Self::turn_ended`]，事件的 `data` 原样由调用方给：结束原因可以是别的类别，也可以缺失。
    async fn turn_ended_with(&self, session: &str, data: Value) {
        self.app
            .context()
            .emit::<SessionEventPoint>(SessionEventNotice {
                session_id: session.into(),
                event: json!({ "type": "turn/end", "data": data }),
            })
            .await;
    }

    fn views(&self, session: &str) -> Watch {
        self.client
            .watch("ftaiComputerUse.views", json!({ "sessionId": session }))
    }
}

fn turn_started(turn: u64) -> Event {
    Event::new("turn/start", json!({ "turn": turn }))
}

/// 一条由定时任务投递的用户消息（同 `authorize.rs`）。
fn scheduled_message() -> Event {
    Event::new(
        "user/message",
        json!({
            "role": "user",
            "content": [{ "type": "text", "text": "每天整理文稿" }],
            "source": { "kind": "schedule" },
        }),
    )
}

/// 卡片列表里这个窗口的那张。
fn card(cards: &Value, window_id: u32) -> Value {
    cards
        .as_array()
        .unwrap_or_else(|| panic!("卡片应当是数组：{cards}"))
        .iter()
        .find(|card| card["windowId"] == window_id)
        .cloned()
        .unwrap_or_else(|| panic!("没有窗口 {window_id} 的卡片：{cards}"))
}

fn window_ids(cards: &Value) -> Vec<u64> {
    let mut ids: Vec<u64> = cards
        .as_array()
        .unwrap()
        .iter()
        .map(|card| card["windowId"].as_u64().unwrap())
        .collect();
    ids.sort();
    ids
}

/// 等假小程序收到满足条件的请求。
async fn wait_helper(
    helper: &FakeHelper,
    what: &str,
    mut condition: impl FnMut(&FakeHelper) -> bool,
) {
    let deadline = tokio::time::Instant::now() + WAIT;
    while !condition(helper) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "等不到小程序收到：{what}；收到的是 {:?}",
            helper.requests()
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

// ── 用例：卡片 ───────────────────────────────────────────────────────────────

#[tokio::test]
async fn 本轮第一次只读窗口状态_出这个窗口的卡片_但卡片里与屏幕上都没有光标() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    assert_eq!(views.next().await, json!([]), "先推当前的整组：还没有卡片");

    h.read_state("s", DOC).await;

    let cards = views.next().await;
    let doc = card(&cards, DOC);
    assert_eq!(doc["bundleId"], TEXTEDIT);
    assert_eq!(doc["label"], "文本编辑");
    assert_eq!(doc["aspect"], json!(800.0 / 600.0), "按窗口尺寸算：{doc}");
    assert_eq!(doc["done"], false);
    assert!(doc["activeAt"].as_u64().is_some_and(|at| at > 0), "{doc}");
    // 只读的动作没有落点，光标等到第一次带落点的动作才出现。
    assert!(doc["cursor"].is_null(), "{doc}");
    tokio::time::sleep(QUIET).await;
    assert!(
        h.helper.calls("cursor.show").is_empty(),
        "屏幕上也没有光标：{:?}",
        h.helper.requests()
    );
}

#[tokio::test]
async fn 之后第一次点击_卡片与屏幕上的光标在落点出现_之后打字按键不移动光标() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", DOC).await;

    h.click("s", DOC).await;
    let clicked = views
        .wait_for(|cards| {
            cards
                .as_array()
                .and_then(|cards| cards.first())
                .is_some_and(|card| !card["cursor"].is_null())
        })
        .await;
    assert_eq!(
        card(&clicked, DOC)["cursor"],
        json!({ "x": 0.5, "y": 0.25, "pulse": 1 })
    );
    wait_helper(&h.helper, "cursor.show", |helper| {
        helper.calls("cursor.show").len() == 1
    })
    .await;

    h.act("s", "computer_type_text", DOC, json!({ "text": "你好" }))
        .await;
    h.act("s", "computer_press_key", DOC, json!({ "key": "return" }))
        .await;
    tokio::time::sleep(QUIET).await;

    assert_eq!(
        h.helper.calls("cursor.show").len(),
        1,
        "打字、按键没有落点，不移动光标：{:?}",
        h.helper.requests()
    );
    let latest = h
        .client
        .watch("ftaiComputerUse.views", json!({ "sessionId": "s" }))
        .next()
        .await;
    assert_eq!(
        card(&latest, DOC)["cursor"],
        json!({ "x": 0.5, "y": 0.25, "pulse": 1 })
    );
}

#[tokio::test]
async fn 第一次悬停拖拽或滚动_光标同样在落点出现_不带脉冲() {
    // 悬停落点 (200, 300)、拖拽终点 (600, 450)、滚动位置 (400, 300)，窗口 800×600。
    let cases = [
        (
            "computer_hover",
            json!({ "point": { "x": 200.0, "y": 300.0 } }),
            (200.0, 300.0),
        ),
        (
            "computer_drag",
            json!({ "from": { "x": 10.0, "y": 10.0 }, "to": { "x": 600.0, "y": 450.0 } }),
            (600.0, 450.0),
        ),
        (
            "computer_scroll",
            json!({ "element": 1, "direction": "down" }),
            (400.0, 300.0),
        ),
    ];
    for (tool, extra, (x, y)) in cases {
        let Some(h) = harness().await else { return };
        h.session("s", vec![turn_started(1)]);
        let mut views = h.views("s");
        let _ = views.next().await;
        h.read_state("s", DOC).await;

        let text = h.act("s", tool, DOC, extra).await;

        let cards = views
            .wait_for(|cards| {
                cards
                    .as_array()
                    .and_then(|cards| cards.first())
                    .is_some_and(|card| !card["cursor"].is_null())
            })
            .await;
        assert_eq!(
            card(&cards, DOC)["cursor"],
            json!({ "x": x / 800.0, "y": y / 600.0, "pulse": 0 }),
            "{tool}：{text}"
        );
        wait_helper(&h.helper, "cursor.show", |helper| {
            !helper.calls("cursor.show").is_empty()
        })
        .await;
        assert_eq!(
            h.helper.calls("cursor.show")[0],
            json!({ "window_id": DOC, "x": x, "y": y, "pulse": false }),
            "{tool}"
        );
    }
}

#[tokio::test]
async fn 点击之后_卡片光标按落点换成比例且脉冲加一_真实光标挪到落点带脉冲_落点不进模型文字() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let first = views.next().await;
    h.read_state("s", DOC).await;
    let after_state = views.next_change(&first).await;

    let text = h.click("s", DOC).await;

    let cards = views.next_change(&after_state).await;
    assert_eq!(
        card(&cards, DOC)["cursor"],
        json!({ "x": 0.5, "y": 0.25, "pulse": 1 }),
        "落点 (400, 150) 在 800×600 的窗口里"
    );
    wait_helper(&h.helper, "带脉冲的 cursor.show", |helper| {
        helper
            .calls("cursor.show")
            .iter()
            .any(|params| params["pulse"] == true)
    })
    .await;
    assert_eq!(
        h.helper.calls("cursor.show").last().unwrap(),
        &json!({ "window_id": DOC, "x": 400.0, "y": 150.0, "pulse": true })
    );

    // 模型这边：回报文字与没有落点时一模一样。
    let report: ActionReport = serde_json::from_value(json!({
        "method": "ax_action", "confirmed": true, "press_carried_command": false, "menu_closed": false,
    }))
    .unwrap();
    assert!(
        text.contains(&render_action(&report)),
        "模型看到的回报不变：{text}"
    );
    assert!(!text.contains("landing"), "{text}");
}

#[tokio::test]
async fn 同一轮操控同一应用的两个窗口_两张卡片() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;

    h.read_state("s", DOC).await;
    h.read_state("s", PANEL).await;

    let cards = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64, PANEL as u64])
        .await;
    assert_eq!(card(&cards, PANEL)["aspect"], json!(1.5));
}

#[tokio::test]
async fn 本轮结束_卡片都变完成且光标为空_真实屏幕上的光标隐藏() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", DOC).await;
    h.click("s", DOC).await;
    let _ = views.wait_for(|cards| !window_ids(cards).is_empty()).await;

    h.turn_ended("s", 1).await;

    let cards = views
        .wait_for(|cards| {
            cards.as_array().is_some_and(|cards| {
                !cards.is_empty() && cards.iter().all(|card| card["done"] == true)
            })
        })
        .await;
    assert!(
        cards
            .as_array()
            .unwrap()
            .iter()
            .all(|card| card["cursor"].is_null()),
        "{cards}"
    );
    wait_helper(&h.helper, "cursor.hide", |helper| {
        !helper.calls("cursor.hide").is_empty()
    })
    .await;
}

#[tokio::test]
async fn 另一个对话占着电脑_当前对话没有卡片() {
    let Some(h) = harness().await else { return };
    h.session("a", vec![turn_started(1)]);
    h.session("b", vec![turn_started(1)]);
    let mut views = h.views("b");
    assert_eq!(views.next().await, json!([]));

    h.read_state("a", DOC).await;
    let refused = h.read_state("b", PANEL).await;
    assert!(
        refused.contains("computer_busy"),
        "b 应当被占用挡住：{refused}"
    );

    views.expect_quiet().await;
}

#[tokio::test]
async fn 定时任务等无人值守的轮次_真实屏幕上的光标照常显示_卡片照常推给核心() {
    // 画中画显不显示由核心按 `isScheduledTurn` 判断（与内置浏览器同一规则），插件照常推卡片、照常显示真实光标。
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1), scheduled_message()]);
    let mut views = h.views("s");
    let _ = views.next().await;

    h.read_state("s", DOC).await;
    h.click("s", DOC).await;

    let _ = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64])
        .await;
    wait_helper(&h.helper, "cursor.show", |helper| {
        !helper.calls("cursor.show").is_empty()
    })
    .await;
}

// ── 用例：帧推送 ─────────────────────────────────────────────────────────────

#[tokio::test]
async fn 取帧_参数下发小程序_第一条是解码配置之后每条一帧_取消订阅就断开小程序的取流() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", DOC).await;
    // 走界面的真实路径：界面看到 `views` 推出这张卡片之后，才拿它的 id 调 `frames` / `focusWindow`。
    let _ = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64])
        .await;

    let mut frames = h.client.watch(
        "ftaiComputerUse.frames",
        json!({ "sessionId": "s", "windowId": DOC, "maxEdge": 800, "fps": 30 }),
    );

    assert_eq!(
        frames.next().await,
        json!({ "kind": "config", "codec": "avc1.640028", "width": 800, "height": 600 }),
        "真实小程序出 Annex B，配置里没有 description，原样转给界面"
    );
    assert_eq!(
        frames.next().await,
        json!({ "kind": "frame", "data": "ZnJhbWU0", "key": true, "ts": 0 })
    );
    let second = frames.next().await;
    assert_eq!(second["kind"], "frame");
    assert_eq!(second["key"], false);
    assert_eq!(
        h.helper.calls("view.stream"),
        vec![json!({ "window_id": DOC, "max_edge": 800, "fps": 30 })]
    );

    frames.cancel();
    wait_helper(&h.helper, "取流连接被断开", |helper| {
        helper.streams_dropped.load(Ordering::SeqCst) == 1
    })
    .await;
}

#[tokio::test]
async fn 打开面板之后面板关掉_面板卡片立刻退场不显示完成_文档卡片照常() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", DOC).await;
    h.read_state("s", PANEL).await;
    let _ = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64, PANEL as u64])
        .await;

    // 面板这张叠在最前，正在取流。
    let mut frames = h.client.watch(
        "ftaiComputerUse.frames",
        json!({ "sessionId": "s", "windowId": PANEL, "maxEdge": 800, "fps": 30 }),
    );
    let _config = frames.next().await;
    h.helper.close(PANEL);

    frames.expect_end().await;
    let cards = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64])
        .await;
    assert_eq!(
        card(&cards, DOC)["done"],
        false,
        "文档卡片照常，不显示完成：{cards}"
    );
}

#[tokio::test]
async fn 小程序没有屏幕录制权限_帧推送以画面不可用结束_不挂住() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", DOC).await;
    // 走界面的真实路径：界面看到 `views` 推出这张卡片之后，才拿它的 id 调 `frames` / `focusWindow`。
    let _ = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64])
        .await;
    h.helper.deny_stream.store(true, Ordering::SeqCst);

    let mut frames = h.client.watch(
        "ftaiComputerUse.frames",
        json!({ "sessionId": "s", "windowId": DOC, "maxEdge": 800, "fps": 30 }),
    );

    let error = frames.expect_error().await;
    assert_eq!(error["code"], "view_unavailable", "{error}");
}

#[tokio::test]
async fn 不是本会话卡片里的窗口_取帧与切前台都拒绝_不碰小程序() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", DOC).await;
    // 文档窗口的卡片已经推出来：拒绝的是卡片里没有的窗口，与卡片还没到无关。
    let _ = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64])
        .await;

    let mut frames = h.client.watch(
        "ftaiComputerUse.frames",
        json!({ "sessionId": "s", "windowId": 99, "maxEdge": 800, "fps": 30 }),
    );
    assert_eq!(frames.expect_error().await["code"], "unknown_window");
    let refused = h
        .client
        .call(
            "ftaiComputerUse.focusWindow",
            json!({ "sessionId": "s", "windowId": 99 }),
        )
        .await
        .expect_err("不是卡片里的窗口");
    assert_eq!(refused["code"], "unknown_window", "{refused}");
    // 别的会话也拿不到这个会话卡片里的窗口。
    let other = h
        .client
        .call(
            "ftaiComputerUse.focusWindow",
            json!({ "sessionId": "other", "windowId": DOC }),
        )
        .await
        .expect_err("别的会话的窗口");
    assert_eq!(other["code"], "unknown_window", "{other}");

    assert!(h.helper.calls("view.stream").is_empty());
    assert!(h.helper.calls("app.focus").is_empty());
}

// ── 用例：切到前台 ───────────────────────────────────────────────────────────

#[tokio::test]
async fn 点画中画的画面_那个应用连同那个窗口切到前台() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", PANEL).await;
    // 用户点的是已经出现的卡片。
    let _ = views
        .wait_for(|cards| window_ids(cards) == vec![PANEL as u64])
        .await;

    let result = h
        .client
        .call(
            "ftaiComputerUse.focusWindow",
            json!({ "sessionId": "s", "windowId": PANEL }),
        )
        .await;

    assert!(result.is_ok(), "{result:?}");
    assert_eq!(
        h.helper.calls("app.focus"),
        vec![json!({ "bundle_id": TEXTEDIT, "window_id": PANEL })]
    );
}

// ── 用例：光标开关 ───────────────────────────────────────────────────────────

#[tokio::test]
async fn 在屏幕上显示操控光标默认开着() {
    let Some(h) = harness().await else { return };
    let setting = h
        .client
        .call("ftaiComputerUse.cursorSetting", json!({}))
        .await;
    assert_eq!(setting, Ok(json!({ "showCursor": true })));
}

#[tokio::test]
async fn 关掉显示操控光标_已显示的立刻隐藏_之后的动作不再显示_画中画里的光标照常() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", DOC).await;
    // 读状态不出光标，先点一下让它出来。
    h.click("s", DOC).await;
    wait_helper(&h.helper, "cursor.show", |helper| {
        !helper.calls("cursor.show").is_empty()
    })
    .await;

    let set = h
        .client
        .call(
            "ftaiComputerUse.setCursorSetting",
            json!({ "showCursor": false }),
        )
        .await;
    assert_eq!(set, Ok(json!({ "showCursor": false })));
    wait_helper(&h.helper, "关掉时立刻 cursor.hide", |helper| {
        !helper.calls("cursor.hide").is_empty()
    })
    .await;
    let shows = h.helper.calls("cursor.show").len();

    h.click("s", DOC).await;

    let cards = views
        .wait_for(|cards| {
            cards
                .as_array()
                .and_then(|cards| cards.first())
                .is_some_and(|card| card["cursor"]["pulse"] == 2)
        })
        .await;
    assert_eq!(
        card(&cards, DOC)["cursor"],
        json!({ "x": 0.5, "y": 0.25, "pulse": 2 }),
        "画中画里的光标照常"
    );
    assert_eq!(
        h.helper.calls("cursor.show").len(),
        shows,
        "关着时不再显示真实光标：{:?}",
        h.helper.requests()
    );
    assert_eq!(
        h.client
            .call("ftaiComputerUse.cursorSetting", json!({}))
            .await,
        Ok(json!({ "showCursor": false }))
    );
    assert!(
        h.dir.path().join("computer-use-settings.json").is_file(),
        "开关存在宿主一侧，与名单放在一起"
    );
}

// ── 用例：图标、窗口关掉与改尺寸 ─────────────────────────────────────────────────────────────

#[tokio::test]
async fn 卡片出现时带应用图标_同一应用只取一次() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;

    h.read_state("s", DOC).await;
    h.read_state("s", PANEL).await;

    let cards = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64, PANEL as u64])
        .await;
    for window_id in [DOC, PANEL] {
        assert_eq!(
            card(&cards, window_id)["icon"],
            format!("data:image/png;base64,{ICON_PNG}"),
            "{cards}"
        );
    }
    assert_eq!(
        h.helper.calls("app.icon"),
        vec![json!({ "bundle_id": TEXTEDIT })],
        "同一个应用只向小程序要一次"
    );
}

#[tokio::test]
async fn 取不到图标时卡片没有图标_照常出现_不报错() {
    let Some(h) = harness().await else { return };
    h.helper.icon_fails.store(true, Ordering::SeqCst);
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;

    let text = h.read_state("s", DOC).await;

    let cards = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64])
        .await;
    assert!(card(&cards, DOC).get("icon").is_none(), "{cards}");
    assert!(
        !text.contains("app_not_found"),
        "取图标失败不进模型的结果：{text}"
    );
    wait_helper(&h.helper, "app.icon", |helper| {
        !helper.calls("app.icon").is_empty()
    })
    .await;
}

#[tokio::test]
async fn 动作之后只查这次落到的应用的窗口_别的应用与本轮结束都不查_不做定时轮询() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.tool(
        "s",
        "computer_get_app_state",
        json!({ "bundle_id": NOTES, "window_id": NOTES_WINDOW }),
    )
    .await;
    h.read_state("s", DOC).await;
    let _ = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64, NOTES_WINDOW as u64])
        .await;
    let before = h.helper.calls("app.windows").len();

    h.click("s", DOC).await;
    wait_helper(&h.helper, "动作之后的 app.windows", |helper| {
        helper.calls("app.windows").len() > before
    })
    .await;
    h.turn_ended("s", 1).await;
    let _ = views
        .wait_for(|cards| {
            cards.as_array().is_some_and(|cards| {
                cards.len() == 2 && cards.iter().all(|card| card["done"] == true)
            })
        })
        .await;
    tokio::time::sleep(Duration::from_millis(1500)).await;

    assert_eq!(
        h.helper.calls("app.windows")[before..],
        [json!({ "bundle_id": TEXTEDIT })],
        "只查了这次点的文本编辑一次；板上的备忘录、本轮结束、之后没有动作时都不查：{:?}",
        h.helper.requests()
    );
}

// ── 用例：本轮不是以完成结束（照 Codex 实测：停止时卡片约 1 秒内直接消失，没有对勾） ─────────────

/// 等到推送里这个会话一张卡片都不剩；途中收到的每一份推送里都不能有完成态的卡片。
async fn expect_removed_without_done(views: &mut Watch, what: &str) {
    loop {
        let cards = views.next().await;
        let list = cards
            .as_array()
            .unwrap_or_else(|| panic!("卡片应当是数组：{cards}"));
        assert!(
            list.iter().all(|card| card["done"] != true),
            "{what}：不是完成的一轮，卡片不能变成完成态，应当直接消失：{cards}"
        );
        if list.is_empty() {
            return;
        }
    }
}

/// 本轮读了面板、点了文档（两张卡片，屏幕上的光标显示着），之后这一轮的 `turn/end` 带着 `data`：
/// 两张卡片立刻从推送里消失，途中不变完成态；屏幕上的光标照样隐藏。
async fn assert_ends_without_done(data: Value, what: &str) {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", PANEL).await;
    h.read_state("s", DOC).await;
    h.click("s", DOC).await;
    let _ = views
        .wait_for(|cards| {
            window_ids(cards) == vec![DOC as u64, PANEL as u64]
                && !card(cards, DOC)["cursor"].is_null()
        })
        .await;
    let hides = h.helper.calls("cursor.hide").len();

    h.turn_ended_with("s", data).await;

    expect_removed_without_done(&mut views, what).await;
    wait_helper(
        &h.helper,
        "本轮结束后隐藏屏幕上的光标",
        |helper| helper.calls("cursor.hide").len() > hides,
    )
    .await;
}

#[tokio::test]
async fn 本轮输出到上限结束_卡片立刻从推送里消失_不经过完成态() {
    assert_ends_without_done(
        json!({ "turn": 1, "reason": { "kind": "max-tokens" } }),
        "max-tokens",
    )
    .await;
}

#[tokio::test]
async fn 本轮被用户停止_卡片立刻从推送里消失_不经过完成态() {
    assert_ends_without_done(
        json!({ "turn": 1, "reason": { "kind": "aborted", "reason": { "kind": "user" } } }),
        "aborted",
    )
    .await;
}

#[tokio::test]
async fn 本轮被中断_卡片立刻从推送里消失_不经过完成态() {
    assert_ends_without_done(
        json!({ "turn": 1, "reason": { "kind": "interrupted" } }),
        "interrupted",
    )
    .await;
}

#[tokio::test]
async fn 本轮被拦下_卡片立刻从推送里消失_不经过完成态() {
    assert_ends_without_done(
        json!({ "turn": 1, "reason": { "kind": "blocked" } }),
        "blocked",
    )
    .await;
}

#[tokio::test]
async fn 本轮出错结束_卡片立刻从推送里消失_不经过完成态() {
    assert_ends_without_done(
        json!({
            "turn": 1,
            "reason": { "kind": "error", "error": { "message": "upstream failed", "code": null } },
        }),
        "error",
    )
    .await;
}

#[tokio::test]
async fn 结束原因认不出_按不是完成处理_卡片立刻从推送里消失() {
    assert_ends_without_done(
        json!({ "turn": 1, "reason": { "kind": "paused" } }),
        "认不出的类别",
    )
    .await;
}

#[tokio::test]
async fn 轮末通知没有结束原因_按不是完成处理_卡片立刻从推送里消失() {
    assert_ends_without_done(json!({ "turn": 1 }), "没有 reason").await;
}

#[tokio::test]
async fn 结束原因里没有类别_按不是完成处理_卡片立刻从推送里消失() {
    assert_ends_without_done(json!({ "turn": 1, "reason": {} }), "reason 里没有 kind").await;
}

#[tokio::test]
async fn 上一轮被停止的结束通知晚到_新一轮的卡片不受影响() {
    // 第 1 轮的 turn/end 还没分发到，第 2 轮已经开始、操作了文档。插件按会话里最近一次 turn/start 取轮次。
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1), turn_started(2)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", DOC).await;
    let _ = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64])
        .await;

    h.turn_ended_with(
        "s",
        json!({ "turn": 1, "reason": { "kind": "aborted", "reason": { "kind": "user" } } }),
    )
    .await;
    // 第 2 轮正常完成：卡片变完成态。迟到的第 1 轮若把它去掉了，这里就等不到完成态。
    h.turn_ended("s", 2).await;

    let cards = views
        .wait_for(|cards| {
            cards
                .as_array()
                .is_some_and(|list| list.is_empty() || list.iter().all(|card| card["done"] == true))
        })
        .await;
    assert_eq!(
        window_ids(&cards),
        vec![DOC as u64],
        "迟到的第 1 轮结束不去掉第 2 轮的卡片：{cards}"
    );
    assert_eq!(card(&cards, DOC)["done"], true, "{cards}");
}

#[tokio::test]
async fn 一轮被停止_卡片消失后同一对话新一轮又操作同一窗口_卡片重新出现且是进行中() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", DOC).await;
    h.click("s", DOC).await;
    let _ = views
        .wait_for(|cards| {
            window_ids(cards) == vec![DOC as u64] && !card(cards, DOC)["cursor"].is_null()
        })
        .await;
    h.turn_ended_with(
        "s",
        json!({ "turn": 1, "reason": { "kind": "aborted", "reason": { "kind": "user" } } }),
    )
    .await;
    expect_removed_without_done(&mut views, "停止").await;

    // 插件的轮次取自引擎里这个会话已记下的 turn/start，这里改不到；新一轮的轮次比对由卡片状态机的用例覆盖，
    // 这里看的是卡片消失之后同一个窗口再被操作时，推送里重新出现进行中的卡片。
    h.turn_started("s", 2).await;
    h.read_state("s", DOC).await;

    let cards = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64])
        .await;
    let doc = card(&cards, DOC);
    assert_eq!(doc["done"], false, "新一轮的卡片是进行中：{cards}");
    assert!(
        doc["cursor"].is_null(),
        "重新出现的卡片还没有带落点的动作，没有光标：{cards}"
    );
}

#[tokio::test]
async fn 这一步把它自己落到的窗口关掉了_不出卡片_不挪光标() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", DOC).await;
    let cards = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64])
        .await;

    // 模型点了面板里的「取消」：动作做完时面板已经关了。
    h.helper.close(PANEL);
    h.click("s", PANEL).await;
    wait_helper(&h.helper, "动作之后查文本编辑的窗口", |helper| {
        helper.calls("app.windows").len() >= 2
    })
    .await;
    tokio::time::sleep(QUIET).await;

    let now = h
        .client
        .watch("ftaiComputerUse.views", json!({ "sessionId": "s" }))
        .next()
        .await;
    assert_eq!(
        window_ids(&now),
        window_ids(&cards),
        "不给关掉的面板出卡片：{now}"
    );
    assert!(
        h.helper.calls("cursor.show").is_empty(),
        "不往关掉的窗口上挪光标：{:?}",
        h.helper.requests()
    );
}

#[tokio::test]
async fn 取流中窗口被拖大小_把新的解码配置转给界面_卡片宽高比跟着变() {
    let Some(h) = harness().await else { return };
    *h.helper.resize_stream.lock().unwrap() = Some((480, 800));
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", DOC).await;
    let _ = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64])
        .await;

    let mut frames = h.client.watch(
        "ftaiComputerUse.frames",
        json!({ "sessionId": "s", "windowId": DOC, "maxEdge": 800, "fps": 30 }),
    );
    let mut configs = Vec::new();
    for _ in 0..6 {
        let item = frames.next().await;
        if item["kind"] == "config" {
            configs.push((item["width"].clone(), item["height"].clone()));
        }
    }

    assert_eq!(
        configs,
        vec![(json!(800), json!(600)), (json!(480), json!(800))],
        "新配置原样转给界面"
    );
    let cards = views
        .wait_for(|cards| {
            cards
                .as_array()
                .and_then(|cards| cards.first())
                .is_some_and(|card| card["aspect"] == json!(0.6))
        })
        .await;
    assert_eq!(card(&cards, DOC)["aspect"], json!(0.6));
}

#[tokio::test]
async fn 取流中小程序崩溃_帧推送以画面不可用结束_下一次带落点的动作重新发光标() {
    let Some(h) = harness().await else { return };
    h.helper.crash_stream.store(true, Ordering::SeqCst);
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.click("s", DOC).await;
    wait_helper(&h.helper, "cursor.show", |helper| {
        helper.calls("cursor.show").len() == 1
    })
    .await;
    // 走界面的真实路径：界面看到 `views` 推出这张卡片之后，才拿它的 id 调 `frames` / `focusWindow`。
    let _ = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64])
        .await;

    let mut frames = h.client.watch(
        "ftaiComputerUse.frames",
        json!({ "sessionId": "s", "windowId": DOC, "maxEdge": 800, "fps": 30 }),
    );
    assert_eq!(frames.expect_error().await["code"], "view_unavailable");

    // 小程序重启后屏幕上没有光标：插件不能以为它还显示着，同一个落点也要重新发。
    h.click("s", DOC).await;
    wait_helper(&h.helper, "重新发 cursor.show", |helper| {
        helper.calls("cursor.show").len() == 2
    })
    .await;
}

#[tokio::test]
async fn 本轮结束后马上开始新一轮_上一轮的完成态卡片照样能切前台() {
    // 完成态卡片在退场（30 秒）之前一直能点，新一轮开始也不提前失效。30 秒到点由卡片状态机的用例按可控时钟测。
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", PANEL).await;
    h.turn_ended("s", 1).await;
    // 用户点的是界面上已经显示成完成态的那张。
    let _ = views
        .wait_for(|cards| {
            window_ids(cards) == vec![PANEL as u64] && card(cards, PANEL)["done"] == true
        })
        .await;

    let focused = h
        .client
        .call(
            "ftaiComputerUse.focusWindow",
            json!({ "sessionId": "s", "windowId": PANEL }),
        )
        .await;
    assert!(focused.is_ok(), "{focused:?}");

    h.turn_started("s", 2).await;
    h.read_state("s", DOC).await;
    let _ = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64, PANEL as u64])
        .await;
    let again = h
        .client
        .call(
            "ftaiComputerUse.focusWindow",
            json!({ "sessionId": "s", "windowId": PANEL }),
        )
        .await;

    assert!(
        again.is_ok(),
        "新一轮开始后上一轮的完成态卡片照样能切前台：{again:?}"
    );
    assert_eq!(
        h.helper.calls("app.focus"),
        vec![
            json!({ "bundle_id": TEXTEDIT, "window_id": PANEL }),
            json!({ "bundle_id": TEXTEDIT, "window_id": PANEL }),
        ]
    );
}

#[tokio::test]
async fn 被控应用整个退出_它的卡片立刻退场_光标在它上面就隐藏_不等下一次动作() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.click("s", DOC).await;
    wait_helper(&h.helper, "文本编辑上的光标", |helper| {
        !helper.calls("cursor.show").is_empty()
    })
    .await;
    h.tool(
        "s",
        "computer_get_app_state",
        json!({ "bundle_id": NOTES, "window_id": NOTES_WINDOW }),
    )
    .await;
    let _ = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64, NOTES_WINDOW as u64])
        .await;

    // 文本编辑退出了，它的窗口随之没了；agent 没有再动作。
    h.helper.textedit_quit.store(true, Ordering::SeqCst);

    let cards = views
        .wait_for(|cards| window_ids(cards) == vec![NOTES_WINDOW as u64])
        .await;
    assert_eq!(card(&cards, NOTES_WINDOW)["done"], false, "{cards}");
    wait_helper(&h.helper, "cursor.hide", |helper| {
        !helper.calls("cursor.hide").is_empty()
    })
    .await;
}

#[tokio::test]
async fn 动作之后查窗口回别的错误_如超时_卡片照常更新_不进模型的结果() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", DOC).await;
    h.read_state("s", PANEL).await;
    let both = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64, PANEL as u64])
        .await;
    let before = h.helper.calls("app.windows").len();

    h.helper.windows_timeout.store(true, Ordering::SeqCst);
    let text = h.click("s", DOC).await;
    wait_helper(&h.helper, "动作之后的 app.windows", |helper| {
        helper.calls("app.windows").len() > before
    })
    .await;
    tokio::time::sleep(QUIET).await;

    let now = h
        .client
        .watch("ftaiComputerUse.views", json!({ "sessionId": "s" }))
        .next()
        .await;
    assert_eq!(
        window_ids(&now),
        window_ids(&both),
        "查不到窗口不等于窗口没了：{now}"
    );
    assert!(
        now.as_array()
            .unwrap()
            .iter()
            .all(|card| card["done"] == false),
        "{now}"
    );
    assert!(
        !card(&now, DOC)["cursor"].is_null(),
        "查不到窗口按还开着算，点击的光标照常落上去：{now}"
    );
    assert!(
        !text.contains("timeout"),
        "查窗口失败不进模型的结果：{text}"
    );
}

// ── 用例：停用电脑操控时屏幕上的光标立刻消失 ──────────────────────

/// 「立刻」的上限：停用之后小程序最迟这么久收到 `cursor.hide`。无依据，只为与「整个停用期间一直挂着」区分开。
const HIDE_WITHIN: Duration = Duration::from_secs(1);

impl Harness {
    /// 关掉「开启此功能」：核心插件随那一行停用（作用域撤销）。
    async fn disable_plugin(&self) {
        self.app.disable("computer-use").unwrap();
        assert_eq!(
            self.app.settled("computer-use").await.unwrap(),
            PluginStatus::Disabled
        );
    }

    /// 停用之后，小程序在 `HIDE_WITHIN` 内收到一次新的 `cursor.hide`（比停用前多一次）。
    async fn expect_hidden_after_disable(&self, hides_before: usize, state: &str) {
        let deadline = tokio::time::Instant::now() + HIDE_WITHIN;
        while self.helper.calls("cursor.hide").len() <= hides_before {
            assert!(
                tokio::time::Instant::now() < deadline,
                "{state}：停用之后屏幕上的光标要立刻消失，小程序没收到 cursor.hide；收到的是 {:?}",
                self.helper.requests()
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // 隐藏之后不能再被显示回来。
        let shows = self.helper.calls("cursor.show").len();
        tokio::time::sleep(QUIET).await;
        assert_eq!(
            self.helper.calls("cursor.show").len(),
            shows,
            "{state}：停用期间光标不能再出现：{:?}",
            self.helper.requests()
        );
    }
}

#[tokio::test]
async fn 停用电脑操控时_光标显示中或已静止降透明度_屏幕上的光标立刻消失() {
    // 静止 2 秒降到 0.4 透明度是小程序自己做的，插件不知道；两种状态在插件这边都是「光标显示着」，停用时一样要隐藏。
    for (state, idle) in [
        ("光标显示中", Duration::ZERO),
        ("光标已静止降透明度", Duration::from_millis(300)),
    ] {
        let Some(h) = harness().await else { return };
        h.session("s", vec![turn_started(1)]);
        h.click("s", DOC).await;
        wait_helper(&h.helper, "cursor.show", |helper| {
            !helper.calls("cursor.show").is_empty()
        })
        .await;
        tokio::time::sleep(idle).await;
        let hides = h.helper.calls("cursor.hide").len();

        h.disable_plugin().await;

        h.expect_hidden_after_disable(hides, state).await;
    }
}

#[tokio::test]
async fn 停用电脑操控时_光标刚被隐藏过又显示出来_屏幕上的光标同样立刻消失() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    h.click("s", DOC).await;
    wait_helper(&h.helper, "cursor.show", |helper| {
        helper.calls("cursor.show").len() == 1
    })
    .await;
    // 关掉「在屏幕上显示操控光标」又打开：光标先被隐藏，下一次带落点的动作再显示出来。
    for show in [false, true] {
        h.client
            .call(
                "ftaiComputerUse.setCursorSetting",
                json!({ "showCursor": show }),
            )
            .await
            .expect("写开关");
    }
    wait_helper(&h.helper, "开关关掉时的 cursor.hide", |helper| {
        !helper.calls("cursor.hide").is_empty()
    })
    .await;
    h.click("s", DOC).await;
    wait_helper(&h.helper, "又显示出来", |helper| {
        helper.calls("cursor.show").len() == 2
    })
    .await;
    let hides = h.helper.calls("cursor.hide").len();

    h.disable_plugin().await;

    h.expect_hidden_after_disable(hides, "光标刚被隐藏过又显示")
        .await;
}

#[tokio::test]
async fn 热替换_停用再启用_光标在停用时消失_启用后不会自己显示回来() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    h.click("s", DOC).await;
    wait_helper(&h.helper, "cursor.show", |helper| {
        !helper.calls("cursor.show").is_empty()
    })
    .await;
    let hides = h.helper.calls("cursor.hide").len();

    h.disable_plugin().await;
    h.expect_hidden_after_disable(hides, "热替换的停用").await;
    let shows = h.helper.calls("cursor.show").len();
    h.app.set_enabled("computer-use", true).unwrap();
    assert_eq!(
        h.app.settled("computer-use").await.unwrap(),
        PluginStatus::Active
    );
    tokio::time::sleep(QUIET).await;

    assert_eq!(
        h.helper.calls("cursor.show").len(),
        shows,
        "启用之后没有新的动作，光标不出现：{:?}",
        h.helper.requests()
    );
}

// ── 用例：CR 后的修改────────────────────────────────────────────────

#[tokio::test]
async fn 取流画面按像素_窗口按点_之后查窗口失败时光标比例仍按窗口的点尺寸算() {
    // 2 倍屏上窗口 1200×800 点，取流的解码配置是 800×533 像素。下一次动作之后查窗口超时或回复读不懂，
    // 这次拿不到窗口的点尺寸：落点 (600, 400) 仍在窗口正中，不能按解码配置的像素尺寸算成 (0.75, 0.75)。
    for failure in ["查窗口超时", "查窗口的回复读不懂"] {
        let Some(h) = harness().await else { return };
        *h.helper.doc_size.lock().unwrap() = Some((1200.0, 800.0));
        *h.helper.stream_size.lock().unwrap() = Some((800, 533));
        *h.helper.click_landing.lock().unwrap() = Some((600.0, 400.0));
        h.session("s", vec![turn_started(1)]);
        let mut views = h.views("s");
        let _ = views.next().await;
        h.read_state("s", DOC).await;
        let _ = views
            .wait_for(|cards| window_ids(cards) == vec![DOC as u64])
            .await;
        // 叠在最前，开始取流：第一行解码配置按像素给。
        let mut frames = h.client.watch(
            "ftaiComputerUse.frames",
            json!({ "sessionId": "s", "windowId": DOC, "maxEdge": 800, "fps": 30 }),
        );
        let config = frames.next().await;
        assert_eq!(
            (config["width"].clone(), config["height"].clone()),
            (json!(800), json!(533)),
            "前提：取流画面是 800×533 像素：{config}"
        );

        match failure {
            "查窗口超时" => h.helper.windows_timeout.store(true, Ordering::SeqCst),
            _ => h.helper.windows_malformed.store(true, Ordering::SeqCst),
        }
        let checks = h.helper.calls("app.windows").len();
        h.click("s", DOC).await;

        let cards = views
            .wait_for(|cards| {
                cards
                    .as_array()
                    .and_then(|cards| cards.first())
                    .is_some_and(|card| !card["cursor"].is_null())
            })
            .await;
        assert!(
            h.helper.calls("app.windows").len() > checks,
            "{failure}：前提是动作之后查过窗口：{:?}",
            h.helper.requests()
        );
        assert_eq!(
            card(&cards, DOC)["cursor"],
            json!({ "x": 0.5, "y": 0.5, "pulse": 1 }),
            "{failure}：落点 (600, 400) 在 1200×800 点的窗口正中，不按取流画面的 800×533 像素算"
        );
        frames.cancel();
    }
}

/// 「立刻」的上限：开流、切前台的请求最迟这么久下发到小程序。无依据，只为与「先等后台任务追上（最多 5 秒）」区分开。
const DISPATCH_WITHIN: Duration = Duration::from_secs(1);
/// 后台任务卡在小程序的慢回复上多久：长于 `DISPATCH_WITHIN`，短于等宿主答复的上限 `WAIT`。
const SLOW_REPLY: Duration = Duration::from_secs(3);

impl Harness {
    /// 文档窗口的卡片已经推出来之后，agent 又点了一下：后台任务去查文本编辑的窗口，小程序迟迟不回（`SLOW_REPLY`）。
    /// 交回时后台任务正卡在这个慢回复上。
    async fn background_stuck_on_slow_reply(&self, views: &mut Watch) {
        let _ = views.next().await;
        self.read_state("s", DOC).await;
        let _ = views
            .wait_for(|cards| window_ids(cards) == vec![DOC as u64])
            .await;
        *self.helper.windows_delay.lock().unwrap() = Some(SLOW_REPLY);
        let checks = self.helper.calls("app.windows").len();
        self.click("s", DOC).await;
        wait_helper(&self.helper, "后台任务发出的 app.windows", |helper| {
            helper.calls("app.windows").len() > checks
        })
        .await;
    }

    /// 小程序在 `DISPATCH_WITHIN` 内收到这个方法的请求。
    async fn expect_dispatched(&self, method: &str, what: &str) {
        let deadline = tokio::time::Instant::now() + DISPATCH_WITHIN;
        while self.helper.calls(method).is_empty() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "{what}：后台任务还卡在慢回复上时，{method} 要立刻下发到小程序，不等后台任务追上；收到的是 {:?}",
                self.helper.requests()
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

#[tokio::test]
async fn 后台任务还在等小程序的慢回复_界面对已出现的卡片开流_立刻下发() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    h.background_stuck_on_slow_reply(&mut views).await;

    let mut frames = h.client.watch(
        "ftaiComputerUse.frames",
        json!({ "sessionId": "s", "windowId": DOC, "maxEdge": 800, "fps": 30 }),
    );

    h.expect_dispatched("view.stream", "开流").await;
    assert_eq!(frames.next().await["kind"], "config");
    frames.cancel();
}

#[tokio::test]
async fn 后台任务还在等小程序的慢回复_点已出现的卡片切前台_立刻下发() {
    // 插件对小程序的每次调用各开一条连接（`call_reconnecting` 每次重连），切前台不与后台任务的慢回复排在同一条连接上，
    // 所以在插件这一层锁得住「不等后台」。
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    h.background_stuck_on_slow_reply(&mut views).await;

    let client = &h.client;
    let focusing = client.call(
        "ftaiComputerUse.focusWindow",
        json!({ "sessionId": "s", "windowId": DOC }),
    );
    let (focused, ()) = tokio::join!(focusing, h.expect_dispatched("app.focus", "切前台"));

    assert!(focused.is_ok(), "{focused:?}");
    assert_eq!(
        h.helper.calls("app.focus"),
        vec![json!({ "bundle_id": TEXTEDIT, "window_id": DOC })]
    );
}

/// 用例结束时（包括断言失败时）把目录改回可写，临时目录才删得掉。
struct ReadOnlyDir(PathBuf);

impl ReadOnlyDir {
    fn new(dir: &std::path::Path) -> ReadOnlyDir {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        ReadOnlyDir(dir.to_path_buf())
    }
}

impl Drop for ReadOnlyDir {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o700));
    }
}

#[tokio::test]
async fn 开关文件写不进去_设置开关以契约里的保存失败码失败_开关不变() {
    // 界面一半按这个码区分不了读写（也不按码挑提示），但它是跨边界的错误码，两侧从同一份 fixture 读。
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    let code = contract["setCursorSetting"]["notSavedCode"].clone();
    assert!(code.is_string(), "契约里要有保存失败的错误码：{contract}");
    let Some(h) = harness().await else { return };

    // 开关文件与始终允许的应用名单放在宿主的数据目录里：目录只读时写不进去。
    let readonly = ReadOnlyDir::new(h.dir.path());
    let refused = h
        .client
        .call(
            "ftaiComputerUse.setCursorSetting",
            json!({ "showCursor": false }),
        )
        .await
        .expect_err("开关文件写不进去时不能报成功");
    drop(readonly);

    assert_eq!(refused["code"], code, "{refused}");
    assert_eq!(
        h.client
            .call("ftaiComputerUse.cursorSetting", json!({}))
            .await,
        Ok(json!({ "showCursor": true })),
        "没写进去，开关仍是原来的开着"
    );
    assert!(
        !h.dir.path().join("computer-use-settings.json").exists(),
        "开关文件没有写出来"
    );
}

// ── 宿主协议的客户端：请求/应答与流（同 `session_grants.rs`）──────────────────

struct Lines(mpsc::UnboundedReceiver<String>);

impl futures::Stream for Lines {
    type Item = String;
    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<String>> {
        self.0.poll_recv(cx)
    }
}

#[derive(Clone)]
struct Client {
    to_host: mpsc::UnboundedSender<String>,
    routes: Arc<Mutex<HashMap<u64, mpsc::UnboundedSender<Value>>>>,
    next_id: Arc<Mutex<u64>>,
}

impl Client {
    fn connect(remote: Arc<Remote>) -> Client {
        let (to_host, incoming) = mpsc::unbounded_channel();
        let (outgoing, mut from_host) = mpsc::unbounded_channel::<String>();
        tokio::spawn(serve_connection(remote, Lines(incoming), outgoing));
        let routes: Arc<Mutex<HashMap<u64, mpsc::UnboundedSender<Value>>>> = Arc::default();
        let routing = routes.clone();
        tokio::spawn(async move {
            while let Some(line) = from_host.recv().await {
                let frame: Value = serde_json::from_str(&line).unwrap();
                let id = frame["id"].as_u64().unwrap();
                if let Some(route) = routing.lock().unwrap().get(&id) {
                    let _ = route.send(frame);
                }
            }
        });
        Client {
            to_host,
            routes,
            next_id: Arc::new(Mutex::new(1)),
        }
    }

    fn send(&self, method: &str, params: Value) -> (u64, mpsc::UnboundedReceiver<Value>) {
        let id = {
            let mut next = self.next_id.lock().unwrap();
            *next += 1;
            *next
        };
        let (sender, receiver) = mpsc::unbounded_channel();
        self.routes.lock().unwrap().insert(id, sender);
        self.to_host
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        (id, receiver)
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, Value> {
        let (_, mut frames) = self.send(method, params);
        let frame = tokio::time::timeout(WAIT, frames.recv())
            .await
            .unwrap_or_else(|_| panic!("{method} 等不到答复"))
            .unwrap_or_else(|| panic!("{method} 的连接断了"));
        match frame.get("error") {
            Some(error) => Err(error.clone()),
            None => Ok(frame["result"].clone()),
        }
    }

    fn watch(&self, method: &str, params: Value) -> Watch {
        let (id, frames) = self.send(method, params);
        Watch {
            method: method.to_owned(),
            id,
            frames,
            to_host: self.to_host.clone(),
        }
    }
}

/// 一个流式方法的订阅。
struct Watch {
    method: String,
    id: u64,
    frames: mpsc::UnboundedReceiver<Value>,
    to_host: mpsc::UnboundedSender<String>,
}

impl Watch {
    async fn frame(&mut self) -> Value {
        let method = &self.method;
        tokio::time::timeout(WAIT, self.frames.recv())
            .await
            .unwrap_or_else(|_| panic!("{method} 等不到推送"))
            .unwrap_or_else(|| panic!("{method} 的连接断了"))
    }

    /// 下一条推送；流出错、结束或等不到时失败。
    async fn next(&mut self) -> Value {
        let frame = self.frame().await;
        let method = &self.method;
        if let Some(error) = frame.get("error") {
            panic!("{method} 出错：{error}");
        }
        frame
            .get("item")
            .cloned()
            .unwrap_or_else(|| panic!("{method} 提前结束：{frame}"))
    }

    /// 跳过与 `previous` 相同的推送，交回第一份不同的。
    async fn next_change(&mut self, previous: &Value) -> Value {
        loop {
            let item = self.next().await;
            if &item != previous {
                return item;
            }
        }
    }

    /// 等到满足条件的一份推送。
    async fn wait_for(&mut self, mut condition: impl FnMut(&Value) -> bool) -> Value {
        loop {
            let item = self.next().await;
            if condition(&item) {
                return item;
            }
        }
    }

    /// 一段时间内没有新的推送（或只推了与上一份相同的空列表）。
    async fn expect_quiet(&mut self) {
        if let Ok(Some(frame)) = tokio::time::timeout(QUIET, self.frames.recv()).await {
            assert_eq!(
                frame.get("item"),
                Some(&json!([])),
                "{} 不该推出卡片：{frame}",
                self.method
            );
        }
    }

    /// 流正常结束（跳过结束前还在路上的推送）。
    async fn expect_end(&mut self) {
        loop {
            let frame = self.frame().await;
            if let Some(error) = frame.get("error") {
                panic!("{} 应当正常结束，却出错：{error}", self.method);
            }
            if frame.get("item").is_none() {
                assert!(frame["result"].is_null(), "{frame}");
                return;
            }
        }
    }

    /// 流以错误结束，交回错误（跳过之前的推送）。
    async fn expect_error(&mut self) -> Value {
        loop {
            let frame = self.frame().await;
            if let Some(error) = frame.get("error") {
                return error.clone();
            }
            assert!(
                frame.get("item").is_some(),
                "{} 应当以错误结束，却正常结束：{frame}",
                self.method
            );
        }
    }

    /// 取消订阅（宿主协议的 `{"cancel": id}`）。
    fn cancel(&self) {
        let _ = self.to_host.send(json!({ "cancel": self.id }).to_string());
    }
}

// ── 与界面一半的契约 ────────────────────────────────────────────────────────

/// 与界面一半共用的契约：根目录 `tests/agent-view-computer-use.test.ts` 读同一份文件。
const CONTRACT: &str = include_str!("fixtures/views-contract.json");

#[tokio::test]
async fn 契约_按与界面共用的方法名与参数调用_推来的卡片与帧条目和契约相同() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    let Some(h) = harness().await else { return };
    let session = contract["session"].as_str().unwrap();
    assert_eq!(contract["views"]["params"]["sessionId"], session);
    h.session(session, vec![turn_started(1)]);

    let mut views = h.client.watch(
        contract["views"]["method"].as_str().unwrap(),
        contract["views"]["params"].clone(),
    );
    let _ = views.next().await;
    h.read_state(
        session,
        contract["card"]["windowId"].as_u64().unwrap() as u32,
    )
    .await;
    // 图标可能晚一步到（插件先出卡片、再补图标），等到带图标的那一份。
    let cards = views
        .wait_for(|cards| {
            cards
                .as_array()
                .and_then(|cards| cards.first())
                .is_some_and(|card| card.get("icon").is_some())
        })
        .await;
    let mut pushed = cards[0].clone();
    // 时刻随运行变化，只核对它是数字；其余字段名与取值同契约。
    assert!(pushed["activeAt"].is_u64(), "{pushed}");
    pushed["activeAt"] = contract["card"]["activeAt"].clone();
    assert_eq!(pushed, contract["card"], "卡片的字段名与取值同契约");

    let mut frames = h.client.watch(
        contract["frames"]["method"].as_str().unwrap(),
        contract["frames"]["params"].clone(),
    );
    for expected in contract["frameItems"].as_array().unwrap() {
        assert_eq!(
            &frames.next().await,
            expected,
            "帧推送条目的字段名与取值同契约"
        );
    }
    frames.cancel();

    h.client
        .call(
            contract["focusWindow"]["method"].as_str().unwrap(),
            contract["focusWindow"]["params"].clone(),
        )
        .await
        .expect("按契约的参数切前台应当成功");
    assert_eq!(
        h.client
            .call(
                contract["cursorSetting"]["method"].as_str().unwrap(),
                contract["cursorSetting"]["params"].clone(),
            )
            .await,
        Ok(json!({ "showCursor": true }))
    );
    assert_eq!(
        h.client
            .call(
                contract["setCursorSetting"]["method"].as_str().unwrap(),
                contract["setCursorSetting"]["params"].clone(),
            )
            .await,
        Ok(contract["setCursorSetting"]["params"].clone())
    );
}

// ── 用例：窗口关掉，卡片立刻退场（照 Codex，小程序盯着每张卡片的窗口）──────────

#[tokio::test]
async fn 后面那张卡片的窗口被关掉_agent_没有再动作_它也立刻退场_不显示完成() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", PANEL).await;
    h.read_state("s", DOC).await;
    let _ = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64, PANEL as u64])
        .await;
    let checks = h.helper.calls("app.windows").len();

    // agent 正在想下一步（或在跑别的命令），没有动作；后面那张（面板，不在最前、没在取流）的窗口关了
    // （用户手动关的，或模型上一步的动作关的，小程序盯窗口都一样报）。
    h.helper.close(PANEL);

    let cards = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64])
        .await;
    assert_eq!(card(&cards, DOC)["done"], false, "{cards}");
    assert_eq!(
        h.helper.calls("app.windows").len(),
        checks,
        "不靠动作之后的核对，也不定时查 app.windows"
    );
}

#[tokio::test]
async fn 本轮结束后_完成态卡片的窗口被关掉_立刻退场_不等_30_秒() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", PANEL).await;
    h.read_state("s", DOC).await;
    let _ = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64, PANEL as u64])
        .await;
    h.turn_ended("s", 1).await;
    let _ = views
        .wait_for(|cards| {
            cards.as_array().is_some_and(|cards| {
                cards.len() == 2 && cards.iter().all(|card| card["done"] == true)
            })
        })
        .await;

    h.helper.close(PANEL);

    let cards = views
        .wait_for(|cards| window_ids(cards) == vec![DOC as u64])
        .await;
    assert_eq!(
        card(&cards, DOC)["done"],
        true,
        "另一张照常是完成态：{cards}"
    );
}

#[tokio::test]
async fn 光标正停在被关掉的窗口上_没有后续动作也一起隐藏() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    h.read_state("s", DOC).await;
    h.click("s", PANEL).await;
    wait_helper(&h.helper, "面板上的光标", |helper| {
        helper
            .calls("cursor.show")
            .iter()
            .any(|params| params["window_id"] == PANEL)
    })
    .await;
    let hides = h.helper.calls("cursor.hide").len();

    h.helper.close(PANEL);

    wait_helper(&h.helper, "cursor.hide", |helper| {
        helper.calls("cursor.hide").len() > hides
    })
    .await;
}

#[tokio::test]
async fn 每个窗口只盯一路_同一窗口反复操作不重复盯_参数带包名与窗口号() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    h.read_state("s", DOC).await;
    h.click("s", DOC).await;
    h.read_state("s", DOC).await;
    h.read_state("s", PANEL).await;
    wait_helper(&h.helper, "两个窗口都在盯", |helper| {
        let watching = helper.watching();
        watching.contains(&DOC) && watching.contains(&PANEL)
    })
    .await;
    tokio::time::sleep(QUIET).await;

    let watches = h.helper.calls("view.watch");
    let on = |window_id: u32| {
        watches
            .iter()
            .filter(|params| params["window_id"] == window_id)
            .count()
    };
    assert_eq!((on(DOC), on(PANEL)), (1, 1), "{watches:?}");
    assert!(
        watches.iter().all(|params| params["bundle_id"] == TEXTEDIT),
        "{watches:?}"
    );
}

#[tokio::test]
async fn 停用电脑操控_盯窗口的连接都断开() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    h.read_state("s", DOC).await;
    h.read_state("s", PANEL).await;
    wait_helper(&h.helper, "两个窗口都在盯", |helper| {
        helper.watching().len() == 2
    })
    .await;

    h.disable_plugin().await;

    wait_helper(&h.helper, "盯窗口的连接都断开", |helper| {
        helper.watching().is_empty()
    })
    .await;
}

/// 托盘或横幅的「停止使用」：这一轮的电脑操控被停掉，卡片立刻从推送里消失、不经过完成态，屏幕上的光标隐藏；
/// 这一轮之后照常以「完成」结束，也不再推出带对勾的卡片。
#[tokio::test]
async fn 停止使用_卡片立刻消失_之后这一轮正常结束也不打对勾() {
    let Some(h) = harness().await else { return };
    h.session("s", vec![turn_started(1)]);
    let mut views = h.views("s");
    let _ = views.next().await;
    h.read_state("s", DOC).await;
    h.click("s", DOC).await;
    let _ = views
        .wait_for(|cards| !card(cards, DOC)["cursor"].is_null())
        .await;
    let hides = h.helper.calls("cursor.hide").len();

    h.client
        .call("ftaiComputerUse.stop", json!({ "sessionId": "s" }))
        .await
        .expect("停止应当成功");

    expect_removed_without_done(&mut views, "停止使用").await;
    wait_helper(&h.helper, "停止后隐藏屏幕上的光标", |helper| {
        helper.calls("cursor.hide").len() > hides
    })
    .await;

    h.turn_ended("s", 1).await;
    views.expect_quiet().await;
}
