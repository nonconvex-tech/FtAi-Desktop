//! 用户在操作时的让路，对齐 Codex。插件这一侧。
//!
//! 小程序遇到用户正在操作被操作的应用时不等，立刻回 `user_interacting`（带 `retry_after_ms`）；
//! 等待放在插件里：睡 `retry_after_ms`（夹在 100～1000 毫秒）后原样重发，直到小程序放行，最多 60 秒。
//! 这里起真的 Agent 核心与电脑操控插件，socket 指向一个按脚本回复的假小程序，直接执行注册的工具，核对：
//! - 小程序收到的请求：次数、每次的内容、相邻两次之间隔了多久（暂停的时钟）；
//! - 模型看到的文字：`user_changed` 与 60 秒上限的原文，等过多久不出现；
//! - 这一轮被中止（工具调用被丢弃）时等待随之取消、不再发请求；`user_active` 不重试。
//!
//! 假小程序的回复按线上的原样字面量写（不经 `cu-protocol` 的类型），与小程序一侧
//! `apps/computer-use/helper/tests/yield_user.rs` 的契约用例锁的是同一份字面量。

// 电脑操控只在 macOS 14 以上注册工具：只在 macOS 上编，系统低于 14 时各用例跳过（见 `harness`）。
#![cfg(target_os = "macos")]

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cu_protocol::{ErrorCode, ErrorData, Request, RpcError};
use ftai_agent::registry::{TOOLS, Tool, ToolResult};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{AgentRef, ToolExecution};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_computer_use::plugin as computer_use;
use ftai_remote::{REMOTE, Remote};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::task::JoinHandle;
use tokio::time::Instant;

const EDITOR: &str = "com.apple.TextEdit";
const EDITOR_NAME: &str = "文本编辑";
const WINDOW: u32 = 1982;

/// 给模型的两句原文。
const CHANGED_TEXT: &str =
    "The user changed '文本编辑'. Call computer_get_app_state before sending more actions.";
const STILL_TEXT: &str = "The user is still interacting with '文本编辑'. Stop computer actions on '文本编辑' for now and ask the user or resume after they finish.";
/// `user_active` 的说法照旧。
const ACTIVE_TEXT: &str = "The user is using the computer. Wait until they stop, then retry.";

// ── 线上的回复（原样字面量） ─────────────────────────────────────────────────────

/// 小程序回的 `user_interacting`：还差 `retry_after_ms` 毫秒用户停手才满 5 秒。
fn interacting(retry_after_ms: u64) -> Value {
    json!({
        "error": {
            "code": -32000,
            "message": "user_interacting",
            "data": { "code": "user_interacting", "retry_after_ms": retry_after_ms }
        }
    })
}

/// 小程序回的 `user_changed`：不带 `retry_after_ms`。
fn changed() -> Value {
    json!({
        "error": {
            "code": -32000,
            "message": "user_changed",
            "data": { "code": "user_changed" }
        }
    })
}

fn user_active() -> Value {
    json!({
        "error": serde_json::to_value(RpcError::business(ErrorData::code(ErrorCode::UserActive)))
            .unwrap()
    })
}

fn clicked() -> Value {
    json!({ "result": { "method": "ax_action", "confirmed": true } })
}

fn found() -> Value {
    json!({ "result": { "elements": [] } })
}

fn state_ok() -> Value {
    json!({
        "result": {
            "app": { "bundle_id": EDITOR, "name": EDITOR_NAME, "pid": 47573 },
            "window_id": WINDOW,
            "launched": false,
            "total_elements": 0,
            "elements": [],
        }
    })
}

// ── 假小程序 ──────────────────────────────────────────────────────────────────

/// 每个方法一串回复：按顺序用，用到最后一条就一直回它。可以在调用之间换掉。
#[derive(Clone, Default)]
struct Script(Arc<Mutex<HashMap<String, VecDeque<Value>>>>);

impl Script {
    fn set(&self, method: &str, replies: Vec<Value>) {
        self.0
            .lock()
            .unwrap()
            .insert(method.to_string(), replies.into());
    }

    fn next(&self, method: &str) -> Option<Value> {
        let mut scripts = self.0.lock().unwrap();
        let queue = scripts.get_mut(method)?;
        if queue.len() > 1 {
            queue.pop_front()
        } else {
            queue.front().cloned()
        }
    }
}

/// 假小程序收到的请求，带收到时（暂停的时钟上）的时刻。
#[derive(Clone, Default)]
struct Received(Arc<Mutex<Vec<(Instant, Request)>>>);

impl Received {
    fn len(&self) -> usize {
        self.0.lock().unwrap().len()
    }

    fn of(&self, method: &str) -> Vec<(Instant, Request)> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, request)| request.method == method)
            .cloned()
            .collect()
    }
}

fn fake_helper(dir: &tempfile::TempDir, script: Script, received: Received) -> PathBuf {
    let socket = dir.path().join("h.sock");
    let listener = UnixListener::bind(&socket).unwrap();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let script = script.clone();
            let received = received.clone();
            tokio::spawn(async move { serve(stream, script, received).await });
        }
    });
    socket
}

/// 一行请求进、一行回复出。回复按脚本原样写上线（`error` 或 `result` 整段照抄，不经协议类型），
/// 没准备的方法回「方法不存在」。
async fn serve(stream: UnixStream, script: Script, received: Received) {
    let (reader, mut writer) = stream.into_split();
    let mut lines = BufReader::new(reader).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let request: Request = serde_json::from_str(&line).unwrap();
        let id = request.id.clone().unwrap_or(Value::Null);
        let reply = script.next(&request.method);
        received.0.lock().unwrap().push((Instant::now(), request));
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

// ── 暂停的时钟 ────────────────────────────────────────────────────────────────

/// 压住暂停时钟的自动推进：之后时钟只随测试手动拨（[`drive`]）。
///
/// 插件与假小程序经真实的 Unix socket 收发。运行时一时无事可做时，自动推进会把时钟直接拨到下一个
/// 定时器（比如等回复的 30 秒超时），回复还在路上就判成超时。tokio 在有 `spawn_blocking` 任务在跑时
/// 不自动推进（current_thread 运行时），这里起一个一直等着的阻塞任务，丢掉这个值时放开。
struct HoldAutoAdvance(Option<std::sync::mpsc::Sender<()>>);

fn hold_auto_advance() -> HoldAutoAdvance {
    let (sender, receiver) = std::sync::mpsc::channel::<()>();
    tokio::task::spawn_blocking(move || {
        let _ = receiver.recv();
    });
    HoldAutoAdvance(Some(sender))
}

impl Drop for HoldAutoAdvance {
    fn drop(&mut self) {
        self.0.take();
    }
}

/// 每步把时钟拨快多少。
const STEP: Duration = Duration::from_millis(10);
/// 每步之间让出几次，让 socket 上的一来一回在不拨时钟的情况下走完。
const YIELDS_PER_STEP: usize = 20;

/// 一步：让出几次，再把时钟拨快 `STEP`。
async fn step() {
    for _ in 0..YIELDS_PER_STEP {
        tokio::task::yield_now().await;
    }
    tokio::time::advance(STEP).await;
}

/// 一步一步拨时钟，直到 `task` 结束；超过 `limit`（时钟上的）还没结束就让用例失败。
async fn drive<T>(task: &mut JoinHandle<T>, limit: Duration) -> T {
    let started = Instant::now();
    loop {
        for _ in 0..YIELDS_PER_STEP {
            if task.is_finished() {
                return task.await.unwrap();
            }
            tokio::task::yield_now().await;
        }
        assert!(
            started.elapsed() < limit,
            "工具调用在 {limit:?}（暂停的时钟）内没有结束"
        );
        tokio::time::advance(STEP).await;
    }
}

// ── 宿主 ────────────────────────────────────────────────────────────────────

struct Harness {
    _dir: tempfile::TempDir,
    _app: App,
    tools: Vec<Tool>,
    script: Script,
    received: Received,
    calls: usize,
}

/// 系统低于 macOS 14、插件没注册工具时返回 `None`，调用方跳过这个用例。
async fn harness() -> Option<Harness> {
    let dir = tempfile::tempdir().unwrap();
    let script = Script::default();
    let received = Received::default();
    let socket = fake_helper(&dir, script.clone(), received.clone());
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
        script,
        received,
        calls: 0,
    })
}

impl Harness {
    fn tool(&self, name: &str) -> &Tool {
        self.tools
            .iter()
            .find(|tool| tool.schema.name == name)
            .unwrap_or_else(|| panic!("没注册 {name}"))
    }

    /// 起一次工具调用（还没开始跑），交给调用方用 [`drive`] 推进或中途丢弃。
    fn spawn(&mut self, name: &str, arguments: Value) -> JoinHandle<ToolResult> {
        self.calls += 1;
        let exec = ToolExecution {
            root_call_id: None,
            token: "token".into(),
            call_id: format!("call-{name}-{}", self.calls),
            name: name.into(),
            arguments: arguments.to_string(),
            agent: AgentRef {
                id: "session-yield-user".into(),
                cwd: None,
            },
            model: None,
        };
        tokio::spawn(self.tool(name).executor.execute(exec, PathBuf::from("/")))
    }

    /// 执行一次工具到结束，返回模型看到的文字与（时钟上）用了多久。
    async fn run(&mut self, name: &str, arguments: Value) -> (String, Duration) {
        let started = Instant::now();
        let mut task = self.spawn(name, arguments);
        let result = drive(&mut task, Duration::from_secs(120)).await;
        (result.text(), started.elapsed())
    }

    /// 先读一次状态，让插件认得应用的显示名（文本编辑）。
    async fn read_state(&mut self) {
        self.script.set("app.state", vec![state_ok()]);
        let (text, _) = self
            .run(
                "computer_get_app_state",
                json!({ "display_title": "读文本编辑", "bundle_id": EDITOR, "window_id": WINDOW }),
            )
            .await;
        assert!(text.contains(&format!("window {WINDOW}")), "{text}");
    }

    async fn click(&mut self) -> (String, Duration) {
        self.run("computer_click", click_args()).await
    }
}

fn click_args() -> Value {
    json!({
        "display_title": "点保存",
        "bundle_id": EDITOR,
        "window_id": WINDOW,
        "element": 3
    })
}

/// 相邻两次请求隔了多久（时钟上）。
fn gaps(requests: &[(Instant, Request)]) -> Vec<Duration> {
    requests
        .windows(2)
        .map(|pair| pair[1].0.duration_since(pair[0].0))
        .collect()
}

/// 模型看到的文字里不能有等过多久、重发了几次这类信息。
fn assert_no_wait_mentioned(text: &str, fed_retry_ms: u64) {
    let lower = text.to_lowercase();
    for word in ["waited", "retry_after", "interacting"] {
        assert!(
            !lower.contains(word),
            "不告诉模型等过：出现了 {word:?}：{text}"
        );
    }
    assert!(
        !text.contains(&fed_retry_ms.to_string()),
        "小程序给的 retry_after_ms 不该出现在给模型的文字里：{text}"
    );
}

// ── 用例 ────────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn 收到_user_interacting_睡一会儿原样重发_直到小程序放行() {
    let Some(mut h) = harness().await else {
        return;
    };
    let _clock = hold_auto_advance();
    h.script.set(
        "app.click",
        vec![interacting(300), interacting(300), clicked()],
    );

    let (text, elapsed) = h.click().await;

    let clicks = h.received.of("app.click");
    assert_eq!(clicks.len(), 3, "两次 user_interacting 之后放行：{text}");
    assert!(
        clicks
            .iter()
            .all(|(_, request)| request.params == clicks[0].1.params),
        "原样重发：{:?}",
        clicks.iter().map(|(_, r)| &r.params).collect::<Vec<_>>()
    );
    assert!(
        text.contains("Action: ax_action, confirmed"),
        "放行之后照常回报动作：{text}"
    );
    assert!(
        elapsed >= Duration::from_millis(600),
        "两次各睡 300 毫秒：{elapsed:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn 读状态与查找同样等到放行() {
    let Some(mut h) = harness().await else {
        return;
    };
    let _clock = hold_auto_advance();

    h.script.set(
        "app.state",
        vec![interacting(200), interacting(200), state_ok()],
    );
    let (text, _) = h
        .run(
            "computer_get_app_state",
            json!({ "display_title": "读文本编辑", "bundle_id": EDITOR, "window_id": WINDOW }),
        )
        .await;
    assert_eq!(h.received.of("app.state").len(), 3, "{text}");
    assert!(text.contains(&format!("window {WINDOW}")), "{text}");

    h.script.set("app.find", vec![interacting(200), found()]);
    let (text, _) = h
        .run(
            "computer_find",
            json!({ "display_title": "找保存", "bundle_id": EDITOR, "window_id": WINDOW, "text": "保存" }),
        )
        .await;
    assert_eq!(h.received.of("app.find").len(), 2, "{text}");
    assert!(!text.contains("user_interacting"), "{text}");
}

#[tokio::test(start_paused = true)]
async fn 等完退回_user_changed_给模型原文() {
    let Some(mut h) = harness().await else {
        return;
    };
    let _clock = hold_auto_advance();
    h.read_state().await;
    h.script.set(
        "app.click",
        vec![interacting(4321), interacting(4321), changed()],
    );

    let (text, _) = h.click().await;

    assert_eq!(h.received.of("app.click").len(), 3, "{text}");
    assert!(text.contains(CHANGED_TEXT), "说法原文：{text}");
    assert_no_wait_mentioned(&text, 4321);
}

#[tokio::test(start_paused = true)]
async fn 直接收到_user_changed_不重试_给模型原文() {
    let Some(mut h) = harness().await else {
        return;
    };
    let _clock = hold_auto_advance();
    h.read_state().await;
    h.script.set("app.click", vec![changed(), clicked()]);

    let (text, elapsed) = h.click().await;

    assert_eq!(
        h.received.of("app.click").len(),
        1,
        "user_changed 不重发：{text}"
    );
    assert!(text.contains(CHANGED_TEXT), "{text}");
    assert!(elapsed < Duration::from_millis(100), "不睡：{elapsed:?}");
}

#[tokio::test(start_paused = true)]
async fn 用户连续操作满_60_秒_给模型还在操作的原文() {
    let Some(mut h) = harness().await else {
        return;
    };
    let _clock = hold_auto_advance();
    h.read_state().await;
    // 用户一直在操作：小程序每次都说还差 5 秒。
    h.script.set("app.click", vec![interacting(5000)]);

    let (text, elapsed) = h.click().await;

    assert!(text.contains(STILL_TEXT), "说法原文：{text}");
    assert_no_wait_mentioned(&text.replace(STILL_TEXT, ""), 5000);
    assert!(
        elapsed >= Duration::from_secs(60),
        "累计等满 60 秒才放弃：{elapsed:?}"
    );
    assert!(
        elapsed <= Duration::from_secs(63),
        "满 60 秒就放弃，不再多等：{elapsed:?}"
    );
    let clicks = h.received.of("app.click");
    assert!(
        clicks.len() >= 60,
        "每次最多睡 1 秒，60 秒里至少重发 60 次：{}",
        clicks.len()
    );
}

#[tokio::test(start_paused = true)]
async fn 重发前的睡眠夹在_100_到_1000_毫秒之间() {
    let Some(mut h) = harness().await else {
        return;
    };
    let _clock = hold_auto_advance();

    for (retry_after_ms, low, high) in [(20, 100, 400), (400, 400, 700), (5000, 1000, 1300)] {
        h.script
            .set("app.click", vec![interacting(retry_after_ms), clicked()]);
        let before = h.received.of("app.click").len();
        let (text, _) = h.click().await;
        let clicks = h.received.of("app.click");
        assert_eq!(
            clicks.len(),
            before + 2,
            "retry_after_ms={retry_after_ms}：{text}"
        );
        let gap = gaps(&clicks[before..])[0];
        assert!(
            gap >= Duration::from_millis(low) && gap < Duration::from_millis(high),
            "retry_after_ms={retry_after_ms}：两次请求隔了 {gap:?}，应在 [{low}, {high}) 毫秒"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn 这一轮被中止时等待随之取消_不再发请求_下一轮第一个调用不被拖住() {
    let Some(mut h) = harness().await else {
        return;
    };
    let _clock = hold_auto_advance();
    h.script.set("app.click", vec![interacting(1000)]);

    let task = h.spawn("computer_click", click_args());
    let started = Instant::now();
    while h.received.of("app.click").len() < 2 {
        assert!(!task.is_finished(), "用户一直在操作时调用不该自己结束");
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "插件应当在等用户、按 retry_after_ms 重发"
        );
        step().await;
    }
    // 用户中止这一轮：Agent 丢弃这次工具调用。
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    let after_abort = h.received.len();

    for _ in 0..500 {
        step().await;
    }
    assert_eq!(
        h.received.len(),
        after_abort,
        "中止之后 5 秒里不该再向小程序发任何请求"
    );

    // 下一轮：用户已经停手，小程序放行。
    h.script.set("app.click", vec![clicked()]);
    let (text, elapsed) = h.click().await;
    assert!(text.contains("Action: ax_action, confirmed"), "{text}");
    assert_eq!(h.received.len(), after_abort + 1, "下一轮只发一次");
    assert!(
        elapsed < Duration::from_millis(100),
        "下一轮的第一个调用不被上一轮的等待拖住：{elapsed:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn user_active_不重试_说法照旧() {
    let Some(mut h) = harness().await else {
        return;
    };
    let _clock = hold_auto_advance();
    h.script.set("app.click", vec![user_active(), clicked()]);

    let (text, elapsed) = h.click().await;

    assert_eq!(h.received.of("app.click").len(), 1, "{text}");
    assert!(text.contains("user_active"), "{text}");
    assert!(text.contains(ACTIVE_TEXT), "{text}");
    assert!(elapsed < Duration::from_millis(100), "不睡：{elapsed:?}");
}

#[tokio::test(start_paused = true)]
async fn 等过之后成功_给模型的文字里没有等待() {
    let Some(mut h) = harness().await else {
        return;
    };
    let _clock = hold_auto_advance();
    h.script.set(
        "app.click",
        vec![interacting(4321), interacting(4321), clicked()],
    );

    let (text, _) = h.click().await;

    assert_eq!(h.received.of("app.click").len(), 3, "{text}");
    assert_no_wait_mentioned(&text, 4321);
    assert!(!text.to_lowercase().contains("wait"), "{text}");
}

#[tokio::test(start_paused = true)]
async fn 契约_插件照线上字面量解读_user_interacting_与_user_changed() {
    // 两侧各自实现、靠字符串对齐：这里的回复是一字不差的线上文本（与小程序一侧的契约用例同一份），
    // 不经 `cu-protocol` 的类型。插件要认出 `user_interacting` 与它的 `retry_after_ms`、认出 `user_changed`。
    let Some(mut h) = harness().await else {
        return;
    };
    let _clock = hold_auto_advance();
    h.read_state().await;
    let wire_interacting: Value = serde_json::from_str(
        r#"{"error":{"code":-32000,"message":"user_interacting","data":{"code":"user_interacting","retry_after_ms":250}}}"#,
    )
    .unwrap();
    let wire_changed: Value = serde_json::from_str(
        r#"{"error":{"code":-32000,"message":"user_changed","data":{"code":"user_changed"}}}"#,
    )
    .unwrap();
    h.script
        .set("app.click", vec![wire_interacting, wire_changed]);

    let (text, _) = h.click().await;

    let clicks = h.received.of("app.click");
    assert_eq!(clicks.len(), 2, "认出 user_interacting 才会重发：{text}");
    let gap = gaps(&clicks)[0];
    assert!(
        gap >= Duration::from_millis(250) && gap < Duration::from_millis(550),
        "按 retry_after_ms 睡：{gap:?}"
    );
    assert!(text.contains(CHANGED_TEXT), "认出 user_changed：{text}");
}

#[tokio::test(start_paused = true)]
async fn 设值_执行动作_恢复窗口同样等到放行_改过时给原文() {
    // 这三个写动作与其他写动作完全一致地受管。
    let Some(mut h) = harness().await else {
        return;
    };
    let _clock = hold_auto_advance();
    h.read_state().await;

    let restored = json!({ "result": {} });
    for (tool, method, args, released) in [
        (
            "computer_set_value",
            "app.setValue",
            json!({
                "display_title": "写值", "bundle_id": EDITOR, "window_id": WINDOW,
                "element": 2, "value": "新内容"
            }),
            clicked(),
        ),
        (
            "computer_perform_action",
            "app.performAction",
            json!({
                "display_title": "按下", "bundle_id": EDITOR, "window_id": WINDOW,
                "element": 3, "action": "AXPress"
            }),
            clicked(),
        ),
        (
            "computer_restore_window",
            "app.restoreWindow",
            json!({ "display_title": "恢复窗口", "bundle_id": EDITOR, "window_id": WINDOW }),
            restored.clone(),
        ),
    ] {
        h.script
            .set(method, vec![interacting(200), interacting(200), released]);
        let (text, _) = h.run(tool, args.clone()).await;
        let sent = h.received.of(method);
        assert_eq!(sent.len(), 3, "{tool}：等到第三次放行：{text}");
        assert!(
            sent.iter()
                .all(|(_, request)| request.params == sent[0].1.params),
            "{tool}：原样重发"
        );
        assert!(
            !text.contains("computer_user_interacting"),
            "{tool}：放行之后照常回报：{text}"
        );

        h.script.set(method, vec![changed()]);
        let (text, _) = h.run(tool, args).await;
        assert!(text.contains(CHANGED_TEXT), "{tool}：{text}");
    }
}

#[tokio::test(start_paused = true)]
async fn user_interacting_没带_retry_after_ms_时按上限睡_1000_毫秒再重发() {
    // 缺 `retry_after_ms` 时按睡眠上限 1000 毫秒。
    let Some(mut h) = harness().await else {
        return;
    };
    let _clock = hold_auto_advance();
    let bare: Value = serde_json::from_str(
        r#"{"error":{"code":-32000,"message":"user_interacting","data":{"code":"user_interacting"}}}"#,
    )
    .unwrap();
    h.script.set("app.click", vec![bare, clicked()]);

    let (text, _) = h.click().await;

    let clicks = h.received.of("app.click");
    assert_eq!(clicks.len(), 2, "认出 user_interacting 就重发：{text}");
    let gap = gaps(&clicks)[0];
    assert!(
        gap >= Duration::from_millis(1000) && gap < Duration::from_millis(1300),
        "没带 retry_after_ms 时睡 1000 毫秒：{gap:?}"
    );
    assert!(text.contains("Action: ax_action, confirmed"), "{text}");
}
