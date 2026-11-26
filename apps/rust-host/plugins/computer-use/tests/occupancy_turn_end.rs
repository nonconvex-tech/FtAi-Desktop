//! 另一个对话已经停了，仍报电脑被占用。
//!
//! 11-13 的现场：对话 A 用电脑操控点计算器，用户在 09:46:34 停掉这一轮（`turn/end` 的原因是 aborted）；
//! 之后 5 分钟里别的对话调电脑操控，一直报 `computer_busy`，说 A 还占着计算器。
//!
//! 占用原来只在 `agent/turn-stopping` 释放。Agent 核心只在正常的停止点发这个事件，取消与出错结束的轮次
//! 不经过它（扩展点表的说明：看 `session/event` 里的 `turn/end`），所以被停掉的那一轮一直占着。
//!
//! 这里起真的 Agent 核心与电脑操控插件，socket 指向一个只实现协议的假小程序；会话按 v4 格式写进临时目录，
//! 轮次结束按引擎落盘时的样子发一条 `session/event`（`turn/end`），看别的对话还取不取得到占用。

// 电脑操控只在 macOS 14 以上注册工具：只在 macOS 上编，系统低于 14 时各用例跳过（见 `harness`）。
// 用 `cfg(unix)` 会让 Linux 也编进来，在工具注册那一步整组失败（MR !78 评审）。
#![cfg(target_os = "macos")]

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use cu_protocol::{Request, Response};
use ftai_agent::registry::{TOOLS, Tool};
use ftai_agent::remote::EngineConfig;
use ftai_ext::{AgentRef, SessionEventNotice, SessionEventPoint, ToolExecution};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_computer_use::plugin as computer_use;
use ftai_remote::{REMOTE, Remote};
use ftai_session::{Event, Header, SessionStore, now_millis};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};

const CALCULATOR: &str = "com.apple.calculator";
const MAPS: &str = "com.apple.Maps";

// ── 假小程序：每个方法回一条固定的成功结果 ─────────────────────────────────────

fn fake_helper(dir: &tempfile::TempDir) -> PathBuf {
    let socket = dir.path().join("h.sock");
    let listener = UnixListener::bind(&socket).unwrap();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(serve(stream));
        }
    });
    socket
}

async fn serve(stream: UnixStream) {
    let (reader, mut writer) = stream.into_split();
    let mut lines = BufReader::new(reader).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let request: Request = serde_json::from_str(&line).unwrap();
        let id = request.id.clone().unwrap_or(Value::Null);
        let bundle_id = request
            .params
            .as_ref()
            .and_then(|params| params["bundle_id"].as_str())
            .unwrap_or("")
            .to_string();
        let result = match request.method.as_str() {
            "app.windows" => json!({ "windows": [window()], "running": true }),
            "app.state" => json!({
                "app": { "bundle_id": bundle_id, "name": "应用", "pid": 4242 },
                "window_id": 7,
                "launched": false,
                "total_elements": 0,
                "elements": [],
            }),
            other => panic!("假小程序没准备 {other}"),
        };
        let mut text = serde_json::to_string(&Response::success(id, result)).unwrap();
        text.push('\n');
        if writer.write_all(text.as_bytes()).await.is_err() {
            return;
        }
    }
}

fn window() -> Value {
    json!({
        "window_id": 7,
        "title": "窗口",
        "main": true,
        "focused": true,
        "minimized": false,
        "on_screen": true,
        "frame": { "x": 0.0, "y": 0.0, "width": 800.0, "height": 600.0 },
    })
}

// ── 宿主 ────────────────────────────────────────────────────────────────────

struct Harness {
    dir: tempfile::TempDir,
    app: App,
    tools: Vec<Tool>,
}

/// 系统低于 macOS 14、插件没注册工具时返回 `None`，调用方跳过这个用例。
async fn harness() -> Option<Harness> {
    let dir = tempfile::tempdir().unwrap();
    let socket = fake_helper(&dir);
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
    let tools = app.context().get(TOOLS).unwrap().global_view();
    if !tools
        .iter()
        .any(|tool| tool.schema.name == "computer_get_app_state")
    {
        eprintln!("跳过：电脑操控只在 macOS 14 以上注册工具");
        return None;
    }
    Some(Harness { dir, app, tools })
}

impl Harness {
    /// 按 v4 格式写一个会话：会话头 + 给定的事件。占用按会话事件里最近的 `turn/start` 记轮次。
    fn session(&self, id: &str, events: Vec<Event>) {
        let store = SessionStore::new(self.dir.path());
        let cwd = self.dir.path().to_string_lossy().into_owned();
        let mut writer = store
            .create_writer(Header::new(id, now_millis(), Some(&cwd)))
            .unwrap();
        writer.append(events).unwrap();
    }

    /// 以某个会话的身份读一次应用状态（要取占用的工具），返回模型看到的文本。
    async fn read_state(&self, session: &str, bundle_id: &str) -> String {
        let tool = self
            .tools
            .iter()
            .find(|tool| tool.schema.name == "computer_get_app_state")
            .unwrap();
        let exec = ToolExecution {
            root_call_id: None,
            token: "token".into(),
            call_id: format!("call-{session}-{bundle_id}"),
            name: "computer_get_app_state".into(),
            arguments: json!({ "display_title": "读状态", "bundle_id": bundle_id, "window_id": 7 })
                .to_string(),
            agent: AgentRef {
                id: session.into(),
                cwd: None,
            },
            model: None,
        };
        tokio::time::timeout(
            Duration::from_secs(10),
            tool.executor.execute(exec, PathBuf::from("/")),
        )
        .await
        .expect("工具执行超时")
        .text()
    }

    /// 引擎记下一条 `turn/end` 时发的 `session/event`。
    async fn turn_ended(&self, session: &str, turn: u64, reason: Value) {
        self.app
            .context()
            .emit::<SessionEventPoint>(SessionEventNotice {
                session_id: session.into(),
                event: json!({ "type": "turn/end", "data": { "turn": turn, "reason": reason } }),
            })
            .await;
    }
}

fn turn_started(turn: u64) -> Event {
    Event::new("turn/start", json!({ "turn": turn }))
}

fn turn_end(turn: u64) -> Event {
    Event::new(
        "turn/end",
        json!({ "turn": turn, "reason": { "kind": "completed" } }),
    )
}

fn aborted_by_user() -> Value {
    json!({ "kind": "aborted", "reason": { "kind": "user" } })
}

fn is_busy(text: &str) -> bool {
    text.contains("computer_busy")
}

// ── 用例 ────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn 占用会话的这一轮被用户停掉_别的对话立刻能用电脑() {
    let Some(h) = harness().await else {
        return;
    };
    h.session("a", vec![turn_started(1)]);
    h.session("b", vec![turn_started(1)]);

    let first = h.read_state("a", CALCULATOR).await;
    assert!(!is_busy(&first), "A 先用，应当取得占用：{first}");
    let blocked = h.read_state("b", MAPS).await;
    assert!(
        is_busy(&blocked),
        "A 的这一轮还在跑，B 应当报占用：{blocked}"
    );

    h.turn_ended("a", 1, aborted_by_user()).await;

    let after = h.read_state("b", MAPS).await;
    assert!(
        !is_busy(&after),
        "A 的这一轮已经以用户中止结束，占用应当随之释放：{after}"
    );
}

#[tokio::test]
async fn 占用会话的这一轮出错结束_同样释放() {
    let Some(h) = harness().await else {
        return;
    };
    h.session("a", vec![turn_started(1)]);
    h.session("b", vec![turn_started(1)]);
    assert!(!is_busy(&h.read_state("a", CALCULATOR).await));

    h.turn_ended(
        "a",
        1,
        json!({ "kind": "error", "error": { "message": "upstream failed", "code": null } }),
    )
    .await;

    let after = h.read_state("b", MAPS).await;
    assert!(!is_busy(&after), "出错结束的轮次同样要释放：{after}");
}

#[tokio::test]
async fn 占用会话的这一轮正常结束_释放() {
    let Some(h) = harness().await else {
        return;
    };
    h.session("a", vec![turn_started(1)]);
    h.session("b", vec![turn_started(1)]);
    assert!(!is_busy(&h.read_state("a", CALCULATOR).await));

    h.turn_ended("a", 1, json!({ "kind": "completed" })).await;

    let after = h.read_state("b", MAPS).await;
    assert!(!is_busy(&after), "正常结束的轮次照旧释放：{after}");
}

#[tokio::test]
async fn 旧轮次的_turn_end_不放掉新一轮的占用() {
    let Some(h) = harness().await else {
        return;
    };
    // A 已经在第 2 轮里用电脑；迟到的第 1 轮收尾不能把第 2 轮的占用放掉。
    h.session("a", vec![turn_started(1), turn_end(1), turn_started(2)]);
    h.session("b", vec![turn_started(1)]);
    assert!(!is_busy(&h.read_state("a", CALCULATOR).await));

    h.turn_ended("a", 1, aborted_by_user()).await;

    assert!(
        is_busy(&h.read_state("b", MAPS).await),
        "第 2 轮还在跑，B 仍应报占用"
    );
}

#[tokio::test]
async fn 别的对话的轮次结束不影响占用者() {
    let Some(h) = harness().await else {
        return;
    };
    h.session("a", vec![turn_started(1)]);
    h.session("b", vec![turn_started(1)]);
    assert!(!is_busy(&h.read_state("a", CALCULATOR).await));

    h.turn_ended("b", 1, aborted_by_user()).await;

    assert!(
        is_busy(&h.read_state("b", MAPS).await),
        "B 自己的轮次结束放不掉 A 的占用"
    );
}

#[tokio::test]
async fn 不是轮次结束的会话事件不释放() {
    let Some(h) = harness().await else {
        return;
    };
    h.session("a", vec![turn_started(1)]);
    h.session("b", vec![turn_started(1)]);
    assert!(!is_busy(&h.read_state("a", CALCULATOR).await));

    h.app
        .context()
        .emit::<SessionEventPoint>(SessionEventNotice {
            session_id: "a".into(),
            event: json!({ "type": "step/end", "data": { "turn": 1, "step": 3 } }),
        })
        .await;

    assert!(
        is_busy(&h.read_state("b", MAPS).await),
        "一步结束不是一轮结束，A 仍占着"
    );
}

#[tokio::test]
async fn 占用方这一轮的_turn_end_已经记下_通知还没送到_别的对话不报占用() {
    // MR !78 评审：释放改到 `session/event` 之后是异步的——`turn/end` 已经记进会话、界面也显示停了，
    // 通知却还排在会话的分发队列里，这时别的对话来用电脑仍会报占用。报占用之前先同步核对占用方的会话事件。
    let Some(h) = harness().await else {
        return;
    };
    // A 的第 1 轮已经记下结束（通知没有发，模拟还在路上），A 又以第 1 轮占了电脑。
    h.session("a", vec![turn_started(1), turn_end(1)]);
    h.session("b", vec![turn_started(1)]);
    assert!(!is_busy(&h.read_state("a", CALCULATOR).await));

    let after = h.read_state("b", MAPS).await;
    assert!(
        !is_busy(&after),
        "A 占用的那一轮已经记下 turn/end，不该再挡住 B：{after}"
    );
}

#[tokio::test]
async fn 占用方后面的轮次结束也释放_前一轮没记下_turn_end_时兜底() {
    // 落盘出错时这一轮可能没有 `turn/end`：同一会话的轮次严格递增，后面任何一轮结束都说明它早已结束。
    let Some(h) = harness().await else {
        return;
    };
    h.session("a", vec![turn_started(1)]);
    h.session("b", vec![turn_started(1)]);
    assert!(!is_busy(&h.read_state("a", CALCULATOR).await));

    h.turn_ended("a", 2, json!({ "kind": "completed" })).await;

    let after = h.read_state("b", MAPS).await;
    assert!(
        !is_busy(&after),
        "A 的第 2 轮都结束了，第 1 轮的占用应当释放：{after}"
    );
}
