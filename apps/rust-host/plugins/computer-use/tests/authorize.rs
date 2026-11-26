//! 授权链的胶水层：`authorize` 与 `tools/pre-execute` 瀑布、`chooseGrant`、`tools/post-execute` 一起走一遍。
//!
//! 纯函数（`gate.rs`、`read_only.rs`、`state_reply.rs`、`grants.rs`）之外，这一段是真正决定「这次调用弹不弹卡、
//! 记不记账、模型看到什么」的地方。这里起真的 Agent 核心与电脑操控插件，会话按 v4 格式写进临时目录：
//!
//! - 工具名过滤与参数解析：不是本插件的工具、参数里没有包名时交给下游；
//! - `catalog::classify` → [`PermissionOutcome`]：固定拒绝、只读类的读写分界；
//! - `pending[call_id]` 的插入与 `chooseGrant` 的找回（包名对不上时不记账）；
//! - `tools/pre-execute` 的询问折叠：下游的拒绝与取消压过这里的询问；
//! - 两条恢复的旧规则：**本会话已允许 + 无人值守仍要拒绝**、**同一轮里拒绝过的应用不再出卡**；
//! - 定时任务只让「当前轮」算无人值守；
//! - 拒绝结果经 `tools/post-execute` 换成结构化 JSON（错误码带 `computer_` 前缀）。
//!
//! 驱动方式同别的插件：直接用 `App` 的 `waterfall::<ToolsPreExecute>` / `waterfall::<ToolsPostExecute>`，
//! 内层（下游）默认放行。`chooseGrant` 走真的宿主协议连接。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_agent::engine::Engine;
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{
    AgentRef, PostExecuteDecision, PreToolDecision, SessionEventNotice, SessionEventPoint,
    ToolContent, ToolExecution, ToolResultData, ToolSettled, ToolsPostExecute, ToolsPreExecute,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_computer_use::{GRANT_RECORD, plugin as computer_use};
use ftai_remote::{REMOTE, Remote, serve_connection};
use ftai_session::{Event, Header, SessionStore, now_millis};
use serde_json::{Value, json};
use tokio::sync::mpsc;

const APP: &str = "com.example.Editor";
const CHROME: &str = "com.google.Chrome";
const TERMINAL: &str = "com.apple.Terminal";
const SYSTEM_SETTINGS: &str = "com.apple.systempreferences";

// ── 宿主 ────────────────────────────────────────────────────────────────────

struct Harness {
    dir: tempfile::TempDir,
    app: App,
    engine: Arc<Engine>,
    client: Client,
}

/// 起 Agent 核心与电脑操控插件。小程序 socket 在测试机上不一定有，工具不注册也无所谓：
/// `tools/pre-execute` 的判定与 remote 方法都无条件挂上。
async fn harness() -> Harness {
    let dir = tempfile::tempdir().unwrap();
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
            json!({ "appPermissionsPath": dir.path().join("computer-use-apps.json") }),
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
    let engine = app.context().get(ENGINE).unwrap();
    Harness {
        client: Client::connect(remote),
        dir,
        app,
        engine,
    }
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

    fn exec(&self, session: &str, name: &str, call_id: &str, arguments: &Value) -> ToolExecution {
        ToolExecution {
            root_call_id: None,
            token: "token".into(),
            call_id: call_id.into(),
            name: name.into(),
            arguments: arguments.to_string(),
            agent: AgentRef {
                id: session.into(),
                cwd: None,
            },
            model: None,
        }
    }

    /// `tools/pre-execute` 的结论；内层（下游）默认放行。
    async fn decide(&self, exec: ToolExecution) -> PreToolDecision {
        self.decide_with(exec, PreToolDecision::Allow).await
    }

    /// 内层（下游）给出别的结论：用来验证询问不会盖过下游的拒绝与取消。
    async fn decide_with(&self, exec: ToolExecution, inner: PreToolDecision) -> PreToolDecision {
        self.app
            .context()
            .waterfall::<ToolsPreExecute, _, _>(exec, move |_| {
                let inner = inner.clone();
                async move { inner }
            })
            .await
    }

    /// `tools/post-execute` 的结论；内层收下原文。
    async fn post_execute(&self, settled: ToolSettled) -> PostExecuteDecision {
        self.app
            .context()
            .waterfall::<ToolsPostExecute, _, _>(settled, |_| async {
                PostExecuteDecision::Accept {
                    content: None,
                    additional_contexts: None,
                }
            })
            .await
    }

    async fn choose_grant(&self, call_id: &str, bundle_id: &str, scope: &str) -> Value {
        self.client
            .call(
                "ftaiComputerUse.chooseGrant",
                json!({ "callId": call_id, "bundleId": bundle_id, "scope": scope }),
            )
            .await
            .expect("chooseGrant 不该报错")
    }
}

/// 一个预设写下的三条会话事件（同宿主组合包的 permission 行）。
fn permission_events(preset: &str) -> Vec<Event> {
    let (mode, policy) = match preset {
        "read-only" => ("read-only", "ask"),
        "workspace-write" | "guardian" => ("workspace-write", "ask"),
        "danger-full-access" => ("danger-full-access", "never"),
        other => panic!("unknown preset {other}"),
    };
    vec![
        Event::new("permission/preset", json!({ "preset": preset })),
        Event::new("sandbox/mode", json!({ "mode": mode })),
        Event::new("approval/policy", json!({ "policy": policy })),
    ]
}

/// 「本会话记住」记进会话日志的那条记录。
fn grant_event(bundle_id: &str) -> Event {
    Event::new(GRANT_RECORD, json!({ "bundle_id": bundle_id }))
}

/// 子 agent 的会话描述：有它就算无人值守。
fn subagent_event() -> Event {
    Event::new(
        "subagent/descriptor",
        json!({ "version": 1, "mode": "continuable", "provider": "spawn", "label": "x" }),
    )
}

/// 一条由定时任务投递的用户消息。
fn scheduled_message() -> Event {
    Event::new(
        "user/message",
        json!({
            "role": "user",
            "content": [{ "type": "text", "text": "提醒我喝水" }],
            "source": { "kind": "schedule" },
        }),
    )
}

fn turn_started(turn: u64) -> Event {
    Event::new("turn/start", json!({ "turn": turn }))
}

/// 一次工具调用记进会话。`arguments` 是参数 JSON 序列化后的字符串，与引擎写下的形状一致；
/// 判定「这一轮拒绝过哪个应用」要靠它把调用 id 对回包名。
fn tool_called(call_id: &str, bundle_id: &str) -> Event {
    let arguments = json!({ "bundle_id": bundle_id }).to_string();
    Event::new(
        "tool/call",
        json!({
            "turn": 1,
            "step": 1,
            "callId": call_id,
            "name": "computer_click",
            "arguments": arguments,
        }),
    )
}

/// 一次审批卡被拒绝：`approval/asked` 记下这次调用的 id，`approval/decided` 记下结论。
fn rejected_approval(approval_id: &str, call_id: &str) -> [Event; 2] {
    [
        Event::new(
            "approval/asked",
            json!({ "id": approval_id, "toolName": "computer_click", "callId": call_id }),
        ),
        Event::new(
            "approval/decided",
            json!({ "id": approval_id, "outcome": "rejected" }),
        ),
    ]
}

// ── 宿主协议的客户端 ─────────────────────────────────────────────────────────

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

    async fn call(&self, method: &str, params: Value) -> Result<Value, Value> {
        let id = {
            let mut next = self.next_id.lock().unwrap();
            *next += 1;
            *next
        };
        let (sender, mut receiver) = mpsc::unbounded_channel();
        self.routes.lock().unwrap().insert(id, sender);
        self.to_host
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        let frame = tokio::time::timeout(Duration::from_secs(10), receiver.recv())
            .await
            .expect("remote call timed out")
            .unwrap();
        match frame.get("error") {
            Some(error) => Err(error.clone()),
            None => Ok(frame["result"].clone()),
        }
    }
}

// ── 工具名过滤、参数解析与分类 ──────────────────────────────────────────────

#[tokio::test]
async fn 不是本插件的工具与缺包名的调用交给下游() {
    let h = harness().await;
    h.session("s1", permission_events("read-only"));

    for (name, arguments) in [
        // 不是本插件的工具。
        ("bash", json!({ "bundle_id": APP })),
        // 不需要授权的那个工具。
        ("computer_list_apps", json!({})),
        // 参数里没有包名。
        ("computer_click", json!({})),
        // 参数不是 JSON 对象。
        ("computer_click", json!([])),
    ] {
        let exec = h.exec("s1", name, "call-1", &arguments);
        assert_eq!(
            h.decide(exec).await,
            PreToolDecision::Allow,
            "{name} {arguments} 不该由电脑操控判定"
        );
    }
}

#[tokio::test]
async fn 固定拒绝的应用不看过名单直接拒绝() {
    let h = harness().await;
    // 连「始终允许」名单里有它也不放行：固定拒绝先于一切。
    h.session(
        "s1",
        [
            permission_events("danger-full-access"),
            vec![grant_event(SYSTEM_SETTINGS)],
        ]
        .concat(),
    );

    let exec = h.exec(
        "s1",
        "computer_click",
        "call-1",
        &json!({ "bundle_id": SYSTEM_SETTINGS }),
    );
    assert!(
        matches!(h.decide(exec).await, PreToolDecision::Deny { .. }),
        "固定拒绝的应用在任何档位下都拒绝"
    );
}

#[tokio::test]
async fn 只读类应用的写动作拒绝读动作放行() {
    let h = harness().await;
    h.session("s1", permission_events("read-only"));

    // 浏览器上的写动作：拒绝，并指向 browser_* 工具。
    let write = h.exec(
        "s1",
        "computer_click",
        "call-1",
        &json!({ "bundle_id": CHROME }),
    );
    match h.decide(write).await {
        PreToolDecision::Deny { reason, .. } => {
            assert!(reason.contains("browser_*"), "{reason}");
            assert!(reason.contains("listing windows"), "{reason}");
        }
        other => panic!("浏览器上的写动作应当拒绝，得到 {other:?}"),
    }

    // 终端上按下菜单：拒绝，但不带浏览器提示。
    let menu = h.exec(
        "s1",
        "computer_menu",
        "call-2",
        &json!({ "bundle_id": TERMINAL }),
    );
    assert!(matches!(h.decide(menu).await, PreToolDecision::Deny { .. }));

    // 只读类应用上的读动作：直接放行，不弹卡。
    let read = h.exec(
        "s1",
        "computer_get_app_state",
        "call-3",
        &json!({ "bundle_id": CHROME, "window_id": 1 }),
    );
    assert_eq!(h.decide(read).await, PreToolDecision::Allow);
}

// ── 询问与记账 ──────────────────────────────────────────────────────────────

#[tokio::test]
async fn 请求批准时出卡并给出多语言说明() {
    let h = harness().await;
    h.session("s1", permission_events("read-only"));

    let exec = h.exec(
        "s1",
        "computer_click",
        "call-1",
        &json!({ "bundle_id": APP }),
    );
    match h.decide(exec).await {
        PreToolDecision::Ask {
            reason,
            display_reason,
            ..
        } => {
            let reason = reason.expect("出卡要带原因");
            assert!(reason.contains(APP), "{reason}");
            let display = display_reason.expect("出卡要带多语言说明");
            assert!(
                display["en"]
                    .as_str()
                    .is_some_and(|text| text.contains(APP))
            );
            assert!(
                display["zh"]
                    .as_str()
                    .is_some_and(|text| text.contains(APP))
            );
        }
        other => panic!("请求批准档位下普通应用应当出卡，得到 {other:?}"),
    }
}

#[tokio::test]
async fn 审批卡选了本会话记住之后同一会话放行() {
    let h = harness().await;
    h.session("s1", permission_events("read-only"));

    let first = h.exec(
        "s1",
        "computer_click",
        "call-1",
        &json!({ "bundle_id": APP }),
    );
    assert!(matches!(h.decide(first).await, PreToolDecision::Ask { .. }));

    // 卡片上选「本会话记住」：按调用 id 找回会话与目标应用，记进会话日志。
    h.choose_grant("call-1", APP, "session").await;

    let retry = h.exec(
        "s1",
        "computer_click",
        "call-2",
        &json!({ "bundle_id": APP }),
    );
    assert_eq!(
        h.decide(retry).await,
        PreToolDecision::Allow,
        "本会话记住之后同一会话不再问"
    );
}

#[tokio::test]
async fn chooseGrant_的包名对不上时什么都不记() {
    let h = harness().await;
    h.session("s1", permission_events("read-only"));

    let first = h.exec(
        "s1",
        "computer_click",
        "call-1",
        &json!({ "bundle_id": APP }),
    );
    assert!(matches!(h.decide(first).await, PreToolDecision::Ask { .. }));

    // 卡片上的包名与这次调用对不上：不记账，也不报错。
    h.choose_grant("call-1", "com.example.Other", "session")
        .await;

    let retry = h.exec(
        "s1",
        "computer_click",
        "call-2",
        &json!({ "bundle_id": APP }),
    );
    assert!(
        matches!(h.decide(retry).await, PreToolDecision::Ask { .. }),
        "包名对不上时不该记下这个应用的授权"
    );
}

#[tokio::test]
async fn chooseGrant_找不到待答复的调用时只记日志() {
    let h = harness().await;
    h.session("s1", permission_events("read-only"));

    // 卡片已经过期：不报错，也不记任何授权。
    h.choose_grant("call-unknown", APP, "always").await;

    let exec = h.exec(
        "s1",
        "computer_click",
        "call-2",
        &json!({ "bundle_id": APP }),
    );
    assert!(matches!(h.decide(exec).await, PreToolDecision::Ask { .. }));
}

// ── 恢复的规则一：本会话已允许 + 无人值守 ──────────────────────────────────

#[tokio::test]
async fn 本会话已允许但无人值守时仍然拒绝() {
    // 子 agent 的 fork 会继承父会话的「本会话记住」记录；无人值守时只认「始终允许」名单。
    let h = harness().await;
    h.session(
        "s1",
        [
            permission_events("read-only"),
            vec![grant_event(APP), subagent_event()],
        ]
        .concat(),
    );

    let exec = h.exec(
        "s1",
        "computer_click",
        "call-1",
        &json!({ "bundle_id": APP }),
    );
    match h.decide(exec).await {
        PreToolDecision::Deny { reason, .. } => {
            assert!(reason.contains("always-allowed"), "{reason}");
        }
        other => panic!("本会话的授权不能传给无人值守的子 agent，得到 {other:?}"),
    }
}

// ── 恢复的规则二：同一轮里拒绝过的应用不再出卡 ─────────────────────────────

#[tokio::test]
async fn 同一轮拒绝过的应用再试不出卡() {
    let h = harness().await;
    h.session(
        "s1",
        [
            permission_events("read-only"),
            vec![turn_started(1)],
            // 会话里的真实顺序：先记下调用，再有审批卡的两条事件。
            vec![tool_called("call-1", APP)],
            rejected_approval("approval-1", "call-1").to_vec(),
        ]
        .concat(),
    );

    // 卡片已经收尾（pending 里没有条目），这一轮里再用同一个应用：直接拒绝，不再出卡。
    let retry = h.exec(
        "s1",
        "computer_click",
        "call-2",
        &json!({ "bundle_id": APP }),
    );
    match h.decide(retry).await {
        PreToolDecision::Deny { reason, .. } => {
            assert!(reason.contains("declined"), "{reason}");
        }
        other => panic!("同一轮里拒绝过的应用不该再出卡，得到 {other:?}"),
    }

    // 换一个应用照常出卡：拒绝只针对这个应用。
    let other = h.exec(
        "s1",
        "computer_click",
        "call-3",
        &json!({ "bundle_id": "com.example.Other" }),
    );
    assert!(matches!(h.decide(other).await, PreToolDecision::Ask { .. }));
}

#[tokio::test]
async fn 待答复里没有条目时同一应用仍然被拒绝() {
    // 插件的 pending 只在内存里（宿主重启就没了），用户拒绝也不发 remote 请求，它说明不了「拒绝过」。
    // 抑制只能靠会话事件反查：tool/call 把调用 id 对回包名，
    // approval/decided(rejected) 给出这一轮被拒绝的调用。
    let h = harness().await;
    h.session(
        "s1",
        [
            permission_events("read-only"),
            vec![turn_started(1), tool_called("call-1", APP)],
            rejected_approval("approval-1", "call-1").to_vec(),
        ]
        .concat(),
    );

    // pending 里没有条目（卡片早已收尾），这次调用仍按「本轮已拒绝」处理。
    let retry = h.exec(
        "s1",
        "computer_click",
        "call-2",
        &json!({ "bundle_id": APP }),
    );
    match h.decide(retry).await {
        PreToolDecision::Deny { reason, .. } => {
            assert!(reason.contains("declined"), "{reason}");
        }
        other => panic!("同一轮里已经拒绝过的应用不该再出卡，得到 {other:?}"),
    }

    // 换一个应用照常出卡：拒绝只针对这个应用。
    let other = h.exec(
        "s1",
        "computer_click",
        "call-3",
        &json!({ "bundle_id": "com.example.Other" }),
    );
    assert!(matches!(h.decide(other).await, PreToolDecision::Ask { .. }));
}

#[tokio::test]
async fn 上一轮的拒绝不在这一轮生效() {
    let h = harness().await;
    h.session(
        "s1",
        [
            permission_events("read-only"),
            vec![turn_started(1)],
            rejected_approval("approval-1", "call-1").to_vec(),
            // 轮次推进：上一轮的拒绝作废。
            vec![turn_started(2)],
        ]
        .concat(),
    );

    // 这一轮里重新问了一次，记下待答复的调用。
    let first = h.exec(
        "s1",
        "computer_click",
        "call-1",
        &json!({ "bundle_id": APP }),
    );
    assert!(matches!(h.decide(first).await, PreToolDecision::Ask { .. }));

    let retry = h.exec(
        "s1",
        "computer_click",
        "call-2",
        &json!({ "bundle_id": APP }),
    );
    assert!(
        matches!(h.decide(retry).await, PreToolDecision::Ask { .. }),
        "上一轮的拒绝不该影响这一轮"
    );
}

// ── 无人值守的「当前轮」判断 ───────────────────────────────────────────────

#[tokio::test]
async fn 历史上由定时任务发起的轮次不影响这一轮() {
    let h = harness().await;
    h.session(
        "s1",
        [
            permission_events("read-only"),
            vec![turn_started(1), scheduled_message()],
            // 下一轮是用户自己发起的。
            vec![turn_started(2)],
        ]
        .concat(),
    );

    let exec = h.exec(
        "s1",
        "computer_click",
        "call-1",
        &json!({ "bundle_id": APP }),
    );
    assert!(
        matches!(h.decide(exec).await, PreToolDecision::Ask { .. }),
        "用户手动发起的这一轮要能问"
    );
}

#[tokio::test]
async fn 当前轮由定时任务发起时无人值守() {
    let h = harness().await;
    h.session(
        "s1",
        [
            permission_events("read-only"),
            vec![turn_started(1), scheduled_message()],
        ]
        .concat(),
    );

    let exec = h.exec(
        "s1",
        "computer_click",
        "call-1",
        &json!({ "bundle_id": APP }),
    );
    match h.decide(exec).await {
        PreToolDecision::Deny { reason, .. } => {
            assert!(reason.contains("always-allowed"), "{reason}");
        }
        other => panic!("定时任务发起的轮次没有人能回答卡片，得到 {other:?}"),
    }
}

// ── 卡片没答复时不抑制同一应用的再次调用 ───────────────────────────────────

#[tokio::test]
async fn 第一次卡片没答复时第二次仍然出卡并各自登记() {
    let h = harness().await;
    h.session("s1", permission_events("read-only"));

    let first = h.exec(
        "s1",
        "computer_click",
        "call-1",
        &json!({ "bundle_id": APP }),
    );
    assert!(matches!(h.decide(first).await, PreToolDecision::Ask { .. }));

    // 第一次的卡片还开着（没有 approval/decided），模型又调了一次同一应用：
    // 这不是「用户拒绝过」，第二次照常出卡。
    let second = h.exec(
        "s1",
        "computer_click",
        "call-2",
        &json!({ "bundle_id": APP }),
    );
    assert!(
        matches!(h.decide(second).await, PreToolDecision::Ask { .. }),
        "第一次的卡片还没答复，第二次仍要出卡"
    );

    // 两次调用各自登记了待答复：两张卡片都能按调用 id 记下「本会话记住」。
    h.choose_grant("call-1", APP, "session").await;
    h.choose_grant("call-2", APP, "session").await;
    let events = SessionStore::new(h.dir.path())
        .read("s1")
        .unwrap()
        .unwrap()
        .events;
    let grants = events
        .iter()
        .filter(|event| event.kind == GRANT_RECORD)
        .count();
    assert_eq!(grants, 2, "两次调用应各自登记一条会话授权");
}

// ── 不会出卡的档位不记待答复的调用 ─────────────────────────────────────────

#[tokio::test]
async fn 替我审批档位不记待答复的调用() {
    let h = harness().await;
    h.session("s1", permission_events("guardian"));

    let first = h.exec(
        "s1",
        "computer_click",
        "call-1",
        &json!({ "bundle_id": APP }),
    );
    assert!(
        matches!(h.decide(first).await, PreToolDecision::Ask { .. }),
        "替我审批交给审查者，执行前判定仍是询问"
    );

    // 这一档不弹卡，卡片上的记账不该生效。
    h.choose_grant("call-1", APP, "session").await;

    let retry = h.exec(
        "s1",
        "computer_click",
        "call-2",
        &json!({ "bundle_id": APP }),
    );
    assert!(
        matches!(h.decide(retry).await, PreToolDecision::Ask { .. }),
        "替我审批的询问不经过卡片，不该被 chooseGrant 记成授权"
    );
}

#[tokio::test]
async fn 审批策略为不询问时不记待答复的调用() {
    let h = harness().await;
    // 不是任何预设（沙箱 workspace-write、审批 never）：由核心直接拒绝，没有卡片。
    h.session(
        "s1",
        vec![
            Event::new("permission/preset", json!({ "preset": "custom" })),
            Event::new("sandbox/mode", json!({ "mode": "workspace-write" })),
            Event::new("approval/policy", json!({ "policy": "never" })),
        ],
    );

    let first = h.exec(
        "s1",
        "computer_click",
        "call-1",
        &json!({ "bundle_id": APP }),
    );
    assert!(matches!(h.decide(first).await, PreToolDecision::Ask { .. }));

    h.choose_grant("call-1", APP, "session").await;

    let retry = h.exec(
        "s1",
        "computer_click",
        "call-2",
        &json!({ "bundle_id": APP }),
    );
    assert!(
        matches!(h.decide(retry).await, PreToolDecision::Ask { .. }),
        "审批策略为 never 时没有卡片，记账不该生效"
    );
}

// ── 瀑布折叠 ────────────────────────────────────────────────────────────────

#[tokio::test]
async fn 下游的拒绝与取消压过这里的询问() {
    let h = harness().await;
    h.session("s1", permission_events("read-only"));

    let deny = PreToolDecision::Deny {
        reason: "outer fence".into(),
        info: None,
    };
    let exec = h.exec(
        "s1",
        "computer_click",
        "call-1",
        &json!({ "bundle_id": APP }),
    );
    assert_eq!(h.decide_with(exec, deny.clone()).await, deny);

    let exec = h.exec(
        "s1",
        "computer_click",
        "call-2",
        &json!({ "bundle_id": APP }),
    );
    assert_eq!(
        h.decide_with(exec, PreToolDecision::Cancel).await,
        PreToolDecision::Cancel
    );

    // 下游只说放行时用这里的询问。
    let exec = h.exec(
        "s1",
        "computer_click",
        "call-3",
        &json!({ "bundle_id": APP }),
    );
    assert!(matches!(
        h.decide_with(exec, PreToolDecision::Allow).await,
        PreToolDecision::Ask { .. }
    ));
}

// ── 拒绝结果给模型的形状 ────────────────────────────────────────────────────

/// 引擎对 `PreToolDecision::Deny` 产出的原文与错误名、错误码。
fn denied(exec: &ToolExecution, reason: &str) -> ToolSettled {
    ToolSettled {
        exec: exec.clone(),
        result: ToolResultData {
            content: vec![ToolContent::text(format!("Error: {reason}"))],
            is_error: true,
            error: None,
            meta: None,
            additional_contexts: None,
            concludes_turn: None,
        },
    }
}

/// 取出 `PostExecuteDecision::Accept` 换上的文本。
fn accepted_text(decision: PostExecuteDecision) -> Option<String> {
    match decision {
        PostExecuteDecision::Accept {
            content: Some(content),
            ..
        } => match content.into_iter().next() {
            Some(ToolContent::Text { text }) => Some(text),
            _ => None,
        },
        _ => None,
    }
}

#[tokio::test]
async fn 拒绝的结果换成带错误码的结构化_JSON() {
    let h = harness().await;
    h.session("s1", permission_events("read-only"));

    let exec = h.exec(
        "s1",
        "computer_click",
        "call-1",
        &json!({ "bundle_id": CHROME }),
    );
    let PreToolDecision::Deny { reason, .. } = h.decide(exec.clone()).await else {
        panic!("浏览器上的写动作应当拒绝");
    };

    let text = accepted_text(h.post_execute(denied(&exec, &reason)).await)
        .expect("拒绝的结果要换成结构化 JSON");
    let value: Value = serde_json::from_str(&text).expect("结果应当是 JSON");
    assert_eq!(value["status"], "error");
    assert_eq!(value["code"], "computer_read_only", "{value}");
    assert!(
        value["message"]
            .as_str()
            .is_some_and(|m| m.contains("browser_*"))
    );

    // 换过一次就用掉了：同一个调用 id 再来一次照旧收下原文。
    assert!(
        accepted_text(h.post_execute(denied(&exec, &reason)).await).is_none(),
        "结构化结果只换一次，不给别的调用留下残余"
    );
}

#[tokio::test]
async fn 各类拒绝的错误码都带_computer_前缀() {
    let h = harness().await;
    h.session("s1", permission_events("read-only"));

    for (name, arguments, code) in [
        (
            "computer_click",
            json!({ "bundle_id": SYSTEM_SETTINGS }),
            "computer_blocked_app",
        ),
        (
            "computer_click",
            json!({ "bundle_id": CHROME }),
            "computer_read_only",
        ),
        (
            "computer_click",
            json!({ "bundle_id": "tech.ft.ftai-desktop" }),
            "computer_self_app",
        ),
    ] {
        let exec = h.exec("s1", name, "call-1", &arguments);
        let PreToolDecision::Deny { reason, info } = h.decide(exec.clone()).await else {
            panic!("{arguments} 应当拒绝");
        };
        let info = info.expect("拒绝要带上错误名与错误码");
        assert_eq!(info.code, code, "{arguments}");

        let text = accepted_text(h.post_execute(denied(&exec, &reason)).await)
            .expect("拒绝的结果要换成结构化 JSON");
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["code"], code, "{value}");
    }
}

#[tokio::test]
async fn 无人值守的拒绝也换成结构化_JSON() {
    let h = harness().await;
    h.session(
        "s1",
        [
            permission_events("read-only"),
            vec![turn_started(1), scheduled_message()],
        ]
        .concat(),
    );

    let exec = h.exec(
        "s1",
        "computer_click",
        "call-1",
        &json!({ "bundle_id": APP }),
    );
    let PreToolDecision::Deny { reason, info } = h.decide(exec.clone()).await else {
        panic!("定时任务发起的轮次应当拒绝");
    };
    assert_eq!(info.expect("带错误码").code, "computer_unattended");

    let text = accepted_text(h.post_execute(denied(&exec, &reason)).await)
        .expect("拒绝的结果要换成结构化 JSON");
    let value: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(value["code"], "computer_unattended", "{value}");
}

// ── 轮次结束只清这一轮及更早的待答复与拒绝结果（MR !78 评审） ───────────────────

/// 引擎记下一条 `turn/end` 时发的 `session/event`。会话事件异步分发，上一轮的这条可能在新一轮已经登记审批之后才到。
async fn turn_ended(h: &Harness, session: &str, turn: u64) {
    h.app
        .context()
        .emit::<SessionEventPoint>(SessionEventNotice {
            session_id: session.into(),
            event: json!({ "type": "turn/end", "data": { "turn": turn, "reason": { "kind": "completed" } } }),
        })
        .await;
}

fn turn_end_event(turn: u64) -> Event {
    Event::new(
        "turn/end",
        json!({ "turn": turn, "reason": { "kind": "completed" } }),
    )
}

/// 会话已经走到第 2 轮：第 1 轮记过开始与结束。
fn second_turn(preset: &str) -> Vec<Event> {
    [
        permission_events(preset),
        vec![turn_started(1), turn_end_event(1), turn_started(2)],
    ]
    .concat()
}

#[tokio::test]
async fn 迟到的上一轮_turn_end_不清新一轮的待答复审批() {
    let h = harness().await;
    h.session("s1", second_turn("read-only"));

    let ask = h.exec(
        "s1",
        "computer_click",
        "call-new",
        &json!({ "bundle_id": APP }),
    );
    assert!(matches!(h.decide(ask).await, PreToolDecision::Ask { .. }));
    // 第 1 轮的结束通知这时才到。
    turn_ended(&h, "s1", 1).await;

    h.choose_grant("call-new", APP, "session").await;
    let retry = h.exec(
        "s1",
        "computer_click",
        "call-retry",
        &json!({ "bundle_id": APP }),
    );
    assert_eq!(
        h.decide(retry).await,
        PreToolDecision::Allow,
        "第 2 轮的审批卡还在等答复，选的「本对话允许」不能被第 1 轮迟到的结束通知丢掉"
    );
}

#[tokio::test]
async fn 迟到的上一轮_turn_end_不清新一轮备好的拒绝结果() {
    let h = harness().await;
    h.session("s1", second_turn("read-only"));

    let exec = h.exec(
        "s1",
        "computer_click",
        "call-new",
        &json!({ "bundle_id": CHROME }),
    );
    let PreToolDecision::Deny { reason, .. } = h.decide(exec.clone()).await else {
        panic!("浏览器上的写动作应当拒绝");
    };
    turn_ended(&h, "s1", 1).await;

    let text = accepted_text(h.post_execute(denied(&exec, &reason)).await)
        .expect("第 2 轮备好的结构化拒绝结果不能被第 1 轮迟到的结束通知清掉");
    let value: Value = serde_json::from_str(&text).expect("结果应当是 JSON");
    assert_eq!(value["code"], "computer_read_only", "{value}");
}

#[tokio::test]
async fn 这一轮自己的_turn_end_照旧清掉待答复审批() {
    let h = harness().await;
    h.session("s1", second_turn("read-only"));

    let ask = h.exec(
        "s1",
        "computer_click",
        "call-new",
        &json!({ "bundle_id": APP }),
    );
    assert!(matches!(h.decide(ask).await, PreToolDecision::Ask { .. }));
    turn_ended(&h, "s1", 2).await;

    // 卡片随这一轮一起消失：之后再来的答复找不到这次调用，不记账。
    h.choose_grant("call-new", APP, "session").await;
    let retry = h.exec(
        "s1",
        "computer_click",
        "call-retry",
        &json!({ "bundle_id": APP }),
    );
    assert!(matches!(h.decide(retry).await, PreToolDecision::Ask { .. }));
}
