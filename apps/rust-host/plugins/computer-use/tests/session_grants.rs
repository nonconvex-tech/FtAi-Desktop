//! 在对话里撤销「本对话允许」（apps/computer-use/README.md）。
//!
//! 起真的 Agent 核心与电脑操控插件，会话按 v4 格式写进临时目录，经宿主协议调用两个新方法：
//!
//! - 折算：同一应用按事件顺序，最后一条是授权才算本对话已允许（`tools/pre-execute` 的判定）；
//! - 判定顺序：撤销之后「请求批准」重新出卡，「完全访问」照常放行，无人值守照常拒绝；
//! - `ftaiComputerUse.revokeSessionGrant`：写一条可忽略的撤销记录；本来就没有授权时直接成功、不写记录；会话写不进去时报
//!   `session_not_writable`，别的写入失败报 `revoke_failed`；
//! - `ftaiComputerUse.watchSessionGrants`：先推当前列表（`{ bundleId, name }`，按这段有效期里第一次授权的时间），之后授权、
//!   撤销都推新列表；名字先取授权记录里存的，再取插件认得的，最后是包名；「始终允许」名单里的应用不列出，
//!   名单变化时也推新列表；
//! - 分叉继承授权与撤销记录，之后各管各的；
//! - 与界面一半共用的契约（`fixtures/session-grants-contract.json`）。
//!
//! 写会话的用例结束时按 `crates/agent/tests/fixtures/session-shapes.json` 核对写法没有超出 0.12 核对过的范围。

#[path = "../../../crates/agent/tests/support/session_shapes.rs"]
mod session_shapes;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_agent::engine::Engine;
use ftai_agent::registry::TOOLS;
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{AgentRef, PreToolDecision, ToolExecution, ToolsPreExecute};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_computer_use::{GRANT_RECORD, plugin as computer_use};
use ftai_remote::{REMOTE, Remote, serve_connection};
use ftai_session::{Event, Header, SessionStore, Writer, now_millis};
use serde_json::{Value, json};
use tokio::sync::mpsc;

const APP: &str = "com.example.Editor";
const OTHER: &str = "com.example.Other";

/// 撤销记录的类型：写进会话日志，格式冻结，直接写字面量锁住（不用常量，改了常量也会红）。
const REVOKE_RECORD: &str = "plugin:ftai/computer-use-revoke";

/// 等宿主答复的上限。新方法还是空壳时调用会卡住，靠它及时变红。
const WAIT: Duration = Duration::from_secs(5);

// ── 宿主 ────────────────────────────────────────────────────────────────────

struct Harness {
    dir: tempfile::TempDir,
    app: App,
    engine: Arc<Engine>,
    client: Client,
}

/// 起 Agent 核心与电脑操控插件（同 `authorize.rs`）。小程序 socket 不一定有，工具不注册也无所谓：
/// `tools/pre-execute` 的判定与 remote 方法都无条件挂上。
async fn harness() -> Harness {
    harness_with(&[]).await
}

/// 假小程序：每个连接读一行请求，一律回 `apps.list` 的结果（同 `contract.rs` 的做法）。插件认得的应用名只从小程序的
/// 回复里来，这里用它把名字交给插件。
#[cfg(unix)]
fn fake_helper(socket: &std::path::Path, apps: &[(&str, &str)]) {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let listener = tokio::net::UnixListener::bind(socket).unwrap();
    let result = json!({
        "apps": apps
            .iter()
            .map(|(bundle_id, name)| json!({ "bundle_id": bundle_id, "name": name, "running": true }))
            .collect::<Vec<_>>(),
    });
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let result = result.clone();
            tokio::spawn(async move {
                let (reader, mut writer) = stream.into_split();
                let mut reader = BufReader::new(reader);
                let mut line = String::new();
                // `connect` 只试连一下就断开：读到 0 字节时什么都不回。
                if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                    return;
                }
                let request: cu_protocol::Request = serde_json::from_str(line.trim_end()).unwrap();
                let id = request.id.unwrap_or(Value::Null);
                let mut text =
                    serde_json::to_string(&cu_protocol::Response::success(id, result)).unwrap();
                text.push('\n');
                let _ = writer.write_all(text.as_bytes()).await;
            });
        }
    });
}

/// 同 [`harness`]，再让插件认得这些应用的名字：经假小程序真的执行一次 `computer_list_apps`。
/// 工具只在 macOS 14 及以上注册（别的系统没有小程序），注册不上时返回 None，用例跳过。
async fn harness_knowing(apps: &[(&str, &str)]) -> Option<Harness> {
    let h = harness_with(apps).await;
    let registry = h.app.context().get(TOOLS).unwrap();
    let Some(tool) = registry
        .global_view()
        .into_iter()
        .find(|tool| tool.schema.name == "computer_list_apps")
    else {
        eprintln!("这个系统上电脑操控不注册工具，插件认不得应用名，跳过");
        return None;
    };
    let exec = ToolExecution {
        root_call_id: None,
        token: "token".into(),
        call_id: "list-apps".into(),
        name: "computer_list_apps".into(),
        arguments: json!({ "display_title": "列出应用" }).to_string(),
        agent: AgentRef {
            id: "lister".into(),
            cwd: None,
        },
        model: None,
    };
    let result = tool
        .executor
        .execute(exec, h.dir.path().to_path_buf())
        .await;
    assert!(!result.is_error, "列应用应当成功：{}", result.text());
    Some(h)
}

/// `apps` 不为空时起假小程序，经组合把 socket 交给插件。
async fn harness_with(apps: &[(&str, &str)]) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let mut config = json!({ "appPermissionsPath": dir.path().join("computer-use-apps.json") });
    #[cfg(unix)]
    if !apps.is_empty() {
        let socket = dir.path().join("h.sock");
        fake_helper(&socket, apps);
        config["socketPath"] = json!(socket);
    }
    #[cfg(not(unix))]
    let _ = apps;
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
    app.compose(&[("agent", Value::Null), ("computer-use", config)])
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
    /// 按 v4 格式写一个会话：会话头 + 给定的事件。写完放开写锁。
    fn session(&self, id: &str, events: Vec<Event>) {
        drop(self.held_session(id, events));
    }

    /// 同 [`Harness::session`]，但一直拿着写锁：模拟会话正被别的进程（0.12）打开着，宿主写不进去。
    fn held_session(&self, id: &str, events: Vec<Event>) -> Writer {
        let store = SessionStore::new(self.dir.path());
        let cwd = self.dir.path().to_string_lossy().into_owned();
        let mut writer = store
            .create_writer(Header::new(id, now_millis(), Some(&cwd)))
            .unwrap();
        writer.append(events).unwrap();
        writer
    }

    /// 会话日志里落盘的全部事件。
    fn events(&self, id: &str) -> Vec<Event> {
        SessionStore::new(self.dir.path())
            .read(id)
            .unwrap()
            .unwrap()
            .events
    }

    /// 会话日志里撤销记录的条数。
    fn revokes(&self, id: &str) -> usize {
        self.events(id)
            .iter()
            .filter(|event| event.kind == REVOKE_RECORD)
            .count()
    }

    /// 会话日志文件（`session.v4.jsonl.zstd`）。
    fn log_file(&self, id: &str) -> std::path::PathBuf {
        SessionStore::new(self.dir.path())
            .find(id)
            .expect("会话已写下")
            .dir
            .join("session.v4.jsonl.zstd")
    }

    fn exec(&self, session: &str, call_id: &str, bundle_id: &str) -> ToolExecution {
        ToolExecution {
            root_call_id: None,
            token: "token".into(),
            call_id: call_id.into(),
            name: "computer_click".into(),
            arguments: json!({ "bundle_id": bundle_id }).to_string(),
            agent: AgentRef {
                id: session.into(),
                cwd: None,
            },
            model: None,
        }
    }

    /// `tools/pre-execute` 对一次 `computer_click` 的结论；内层（下游）默认放行。
    async fn decide(&self, session: &str, call_id: &str, bundle_id: &str) -> PreToolDecision {
        let exec = self.exec(session, call_id, bundle_id);
        self.app
            .context()
            .waterfall::<ToolsPreExecute, _, _>(exec, |_| async { PreToolDecision::Allow })
            .await
    }

    /// 审批卡上选定授权范围（同界面发的 `ftaiComputerUse.chooseGrant`）。
    async fn choose_grant(&self, call_id: &str, bundle_id: &str, scope: &str) {
        self.client
            .call(
                "ftaiComputerUse.chooseGrant",
                json!({ "callId": call_id, "bundleId": bundle_id, "scope": scope }),
            )
            .await
            .expect("chooseGrant 不该报错");
    }

    /// 走一遍真实的「本对话允许」：先出卡，再在卡上选 session。
    async fn grant_by_card(&self, session: &str, call_id: &str, bundle_id: &str) {
        assert!(
            matches!(
                self.decide(session, call_id, bundle_id).await,
                PreToolDecision::Ask { .. }
            ),
            "{bundle_id} 在 {session} 里还没允许，应当出卡"
        );
        self.choose_grant(call_id, bundle_id, "session").await;
    }

    async fn revoke(&self, session: &str, bundle_id: &str) -> Result<Value, Value> {
        self.client
            .call(
                "ftaiComputerUse.revokeSessionGrant",
                json!({ "sessionId": session, "bundleId": bundle_id }),
            )
            .await
    }

    fn watch(&self, session: &str) -> Watch {
        self.client.watch(
            "ftaiComputerUse.watchSessionGrants",
            json!({ "sessionId": session }),
        )
    }
}

/// 一个预设写下的三条会话事件（同宿主组合包的 permission 行）。
fn permission_events(preset: &str) -> Vec<Event> {
    let (mode, policy) = match preset {
        "read-only" => ("read-only", "ask"),
        "danger-full-access" => ("danger-full-access", "never"),
        other => panic!("unknown preset {other}"),
    };
    vec![
        Event::new("permission/preset", json!({ "preset": preset })),
        Event::new("sandbox/mode", json!({ "mode": mode })),
        Event::new("approval/policy", json!({ "policy": policy })),
    ]
}

/// 插件写下的会话记录：可忽略，0.12 读到时跳过。
fn plugin_record(kind: &str, bundle_id: &str) -> Event {
    let mut event = Event::new(kind, json!({ "bundle_id": bundle_id }));
    event.ignorable = true;
    event
}

fn grant(bundle_id: &str) -> Event {
    plugin_record(GRANT_RECORD, bundle_id)
}

fn revoke(bundle_id: &str) -> Event {
    plugin_record(REVOKE_RECORD, bundle_id)
}

/// 新写法的授权记录：顺带存下当时的显示名。
fn named_grant(bundle_id: &str, name: &str) -> Event {
    let mut event = Event::new(
        GRANT_RECORD,
        json!({ "bundle_id": bundle_id, "name": name }),
    );
    event.ignorable = true;
    event
}

/// 子 agent 的会话描述：有它就算无人值守。字段照真实的描述写全（`agentModel`、`agentProvider` 是 0.12 核对过的
/// 必有键），会话格式核对才不会把测试自己造的残缺事件当成新写法。
fn subagent_event() -> Event {
    Event::new(
        "subagent/descriptor",
        json!({
            "version": 1,
            "mode": "continuable",
            "provider": "spawn",
            "label": "x",
            "agentModel": "m",
            "agentProvider": "p",
        }),
    )
}

/// 区块里的一行：没有已知的应用名时与审批卡一样退回包名（测试机上没有小程序，取不到名字）。
fn row(bundle_id: &str) -> Value {
    json!({ "bundleId": bundle_id, "name": bundle_id })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verdict {
    Allow,
    Ask,
    Deny,
}

fn verdict(decision: &PreToolDecision) -> Verdict {
    match decision {
        PreToolDecision::Allow => Verdict::Allow,
        PreToolDecision::Ask { .. } => Verdict::Ask,
        _ => Verdict::Deny,
    }
}

// ── 宿主协议的客户端：请求/应答与流 ─────────────────────────────────────────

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

    /// 发一个请求，交回这个 id 上宿主发来的全部帧。
    fn send(&self, method: &str, params: Value) -> mpsc::UnboundedReceiver<Value> {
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
        receiver
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, Value> {
        let mut frames = self.send(method, params);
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
        Watch {
            method: method.to_owned(),
            frames: self.send(method, params),
        }
    }
}

/// 一个流式方法的订阅。
struct Watch {
    method: String,
    frames: mpsc::UnboundedReceiver<Value>,
}

impl Watch {
    /// 下一条推送；流出错、结束或等不到时失败。
    async fn next(&mut self) -> Value {
        let method = &self.method;
        let frame = tokio::time::timeout(WAIT, self.frames.recv())
            .await
            .unwrap_or_else(|_| panic!("{method} 等不到推送"))
            .unwrap_or_else(|| panic!("{method} 的连接断了"));
        if let Some(error) = frame.get("error") {
            panic!("{method} 出错：{error}");
        }
        frame
            .get("item")
            .cloned()
            .unwrap_or_else(|| panic!("{method} 提前结束：{frame}"))
    }

    /// 跳过与 `previous` 相同的推送（实现可以多推一份没变的列表），交回第一份不同的。
    async fn next_change(&mut self, previous: &Value) -> Value {
        loop {
            let item = self.next().await;
            if &item != previous {
                return item;
            }
        }
    }
}

// ── 折算：同一应用以最后一条为准 ───────────────────────────────────────────

#[tokio::test]
async fn 本对话授权按事件顺序折算_同一应用以最后一条为准() {
    let h = harness().await;
    let upper = APP.to_ascii_uppercase();
    let lower = APP.to_ascii_lowercase();
    // (说明, 会话里的授权与撤销记录, 这次调用的目标, 「请求批准」下应得的结论)
    let cases: Vec<(&str, Vec<Event>, &str, Verdict)> = vec![
        ("只有授权", vec![grant(APP)], APP, Verdict::Allow),
        (
            "授权、撤销",
            vec![grant(APP), revoke(APP)],
            APP,
            Verdict::Ask,
        ),
        (
            "授权、撤销、再授权",
            vec![grant(APP), revoke(APP), grant(APP)],
            APP,
            Verdict::Allow,
        ),
        (
            "授权、撤销、再授权、再撤销",
            vec![grant(APP), revoke(APP), grant(APP), revoke(APP)],
            APP,
            Verdict::Ask,
        ),
        ("只有撤销", vec![revoke(APP)], APP, Verdict::Ask),
        (
            "两个应用各自独立：撤销了的那个要问",
            vec![grant(APP), grant(OTHER), revoke(APP)],
            APP,
            Verdict::Ask,
        ),
        (
            "两个应用各自独立：没撤销的那个照常放行",
            vec![grant(APP), grant(OTHER), revoke(APP)],
            OTHER,
            Verdict::Allow,
        ),
        (
            "包名大小写不敏感：撤销写成大写也撤掉",
            vec![grant(APP), revoke(&upper)],
            APP,
            Verdict::Ask,
        ),
        (
            "包名大小写不敏感：撤销后以小写再授权，按大写调用也放行",
            vec![grant(APP), revoke(APP), grant(&lower)],
            &upper,
            Verdict::Allow,
        ),
    ];
    let mut wrong = Vec::new();
    for (index, (label, records, target, expected)) in cases.into_iter().enumerate() {
        let session = format!("s{index}");
        h.session(&session, [permission_events("read-only"), records].concat());
        let got = verdict(&h.decide(&session, "call-1", target).await);
        if got != expected {
            wrong.push(format!("{label}：应为 {expected:?}，得到 {got:?}"));
        }
    }
    assert!(wrong.is_empty(), "折算不对：\n{}", wrong.join("\n"));
}

// ── 判定顺序 ────────────────────────────────────────────────────────────────

#[tokio::test]
async fn 请求批准下撤销之后下一次调用重新出卡() {
    let h = harness().await;
    h.session("s1", permission_events("read-only"));
    h.grant_by_card("s1", "call-1", APP).await;
    assert_eq!(
        verdict(&h.decide("s1", "call-2", APP).await),
        Verdict::Allow,
        "本对话允许之后不再问"
    );

    h.revoke("s1", APP).await.expect("撤销应当成功");

    assert_eq!(
        verdict(&h.decide("s1", "call-3", APP).await),
        Verdict::Ask,
        "撤销之后下一次调用要重新出卡"
    );
    session_shapes::check(h.dir.path());
}

#[tokio::test]
async fn 完全访问下照常能撤销且不影响放行() {
    let h = harness().await;
    h.session(
        "s1",
        [permission_events("danger-full-access"), vec![grant(APP)]].concat(),
    );

    h.revoke("s1", APP)
        .await
        .expect("完全访问下也能撤销本对话授权");

    assert_eq!(
        verdict(&h.decide("s1", "call-1", APP).await),
        Verdict::Allow,
        "完全访问本来就不问，撤销不改变这一点"
    );
    session_shapes::check(h.dir.path());
}

#[tokio::test]
async fn 无人值守仍排在本对话授权之前() {
    let h = harness().await;
    h.session(
        "s1",
        [
            permission_events("read-only"),
            vec![grant(APP), subagent_event()],
        ]
        .concat(),
    );

    h.revoke("s1", APP).await.expect("撤销应当成功");
    match h.decide("s1", "call-1", APP).await {
        PreToolDecision::Deny { reason, .. } => {
            assert!(reason.contains("always-allowed"), "{reason}");
        }
        other => panic!("无人值守没有界面可问，撤销后仍应拒绝，得到 {other:?}"),
    }

    // 撤销后再授权（以最后一条为准是已允许），无人值守仍只认「始终允许」名单。
    h.session(
        "s2",
        [
            permission_events("read-only"),
            vec![grant(APP), revoke(APP), grant(APP), subagent_event()],
        ]
        .concat(),
    );
    match h.decide("s2", "call-1", APP).await {
        PreToolDecision::Deny { reason, .. } => {
            assert!(reason.contains("always-allowed"), "{reason}");
        }
        other => panic!("本对话的授权不能传给无人值守，得到 {other:?}"),
    }
    session_shapes::check(h.dir.path());
}

// ── 撤销方法 ────────────────────────────────────────────────────────────────

#[tokio::test]
async fn 撤销写下一条可忽略的撤销记录() {
    let h = harness().await;
    h.session("s1", permission_events("read-only"));
    h.grant_by_card("s1", "call-1", APP).await;

    h.revoke("s1", APP).await.expect("撤销应当成功");

    let events = h.events("s1");
    let revokes: Vec<&Event> = events
        .iter()
        .filter(|event| event.kind == REVOKE_RECORD)
        .collect();
    assert_eq!(revokes.len(), 1, "一次撤销写一条撤销记录");
    let record = revokes[0];
    assert_eq!(record.data, json!({ "bundle_id": APP }), "内容只有包名");
    assert!(record.ignorable, "0.12 不认识这条记录，必须可忽略");
    let granted = events
        .iter()
        .position(|event| event.kind == GRANT_RECORD)
        .expect("卡片上的授权记下了");
    let revoked = events
        .iter()
        .position(|event| event.kind == REVOKE_RECORD)
        .unwrap();
    assert!(revoked > granted, "撤销记录追加在授权之后");

    // 写法不超出 0.12 核对过的范围（插件记录按 `plugin:*` 核对信封）。
    session_shapes::check(h.dir.path());
}

#[tokio::test]
async fn 没有这条授权时撤销返回成功且不写记录_可以重复调用() {
    let h = harness().await;
    h.session("s1", permission_events("read-only"));

    h.revoke("s1", APP)
        .await
        .expect("本对话没有这个应用的授权时撤销也成功");
    h.revoke("s1", APP).await.expect("重复撤销也成功");
    assert_eq!(h.revokes("s1"), 0, "本来就没有授权时不写撤销记录");

    h.session(
        "s2",
        [permission_events("read-only"), vec![grant(APP)]].concat(),
    );
    h.revoke("s2", APP).await.expect("撤销应当成功");
    h.revoke("s2", APP).await.expect("已经撤销过，再撤销也成功");
    h.revoke("s2", &APP.to_ascii_uppercase())
        .await
        .expect("包名写成大写再撤销也成功");
    assert_eq!(
        h.revokes("s2"),
        1,
        "只有第一次撤销写记录；撤销过之后本来就没有授权了，不再写"
    );
    assert_eq!(verdict(&h.decide("s2", "call-1", APP).await), Verdict::Ask);

    // 没有授权时直接返回成功，不去取写句柄：会话正被别的进程打开着也一样成功。
    let _held = h.held_session("s3", permission_events("read-only"));
    h.revoke("s3", APP)
        .await
        .expect("没有授权时不写会话，会话写不进去也不影响");
    session_shapes::check(h.dir.path());
}

/// 会话写不进去之外的写入失败：日志文件改成只读，取写锁照常成功，追加时失败。
#[cfg(unix)]
#[tokio::test]
async fn 写不进会话之外的写入失败返回_revoke_failed() {
    use std::os::unix::fs::PermissionsExt;
    let h = harness().await;
    h.session(
        "s1",
        [permission_events("read-only"), vec![grant(APP)]].concat(),
    );
    let log = h.log_file("s1");
    std::fs::set_permissions(&log, std::fs::Permissions::from_mode(0o444)).unwrap();
    if std::fs::OpenOptions::new().append(true).open(&log).is_ok() {
        // 以 root 运行时只读文件照样写得进去，造不出这种失败。
        eprintln!("只读的会话日志仍然可写（可能以 root 运行），跳过");
        return;
    }

    let error = h
        .revoke("s1", APP)
        .await
        .expect_err("追加撤销记录失败时要报错");
    assert_eq!(error["code"], "revoke_failed", "{error}");

    // 没撤成：授权仍在。
    assert_eq!(
        verdict(&h.decide("s1", "call-1", APP).await),
        Verdict::Allow
    );
}

#[tokio::test]
async fn 会话写不进去时返回_session_not_writable() {
    let h = harness().await;
    // 会话正被别的进程（如 0.12）打开着写：宿主拿不到写锁。
    let _held = h.held_session(
        "s1",
        [permission_events("read-only"), vec![grant(APP)]].concat(),
    );

    let error = h
        .revoke("s1", APP)
        .await
        .expect_err("会话写不进去时撤销要报错，界面据此保留这一行并提示");
    assert_eq!(error["code"], "session_not_writable", "{error}");

    // 没撤成：授权仍在，下一次调用照常放行。
    assert_eq!(
        verdict(&h.decide("s1", "call-1", APP).await),
        Verdict::Allow
    );
}

// ── 流 ──────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn 订阅先推当前列表_元素是包名与名字_按授权时间排序() {
    let h = harness().await;
    // 先授权 OTHER 再授权 APP：顺序按授权时间，不按包名的字母序。
    h.session(
        "s1",
        [
            permission_events("read-only"),
            vec![grant(OTHER), grant(APP)],
        ]
        .concat(),
    );
    h.session("empty", permission_events("read-only"));
    h.session(
        "revoked",
        [
            permission_events("read-only"),
            vec![grant(APP), revoke(APP)],
        ]
        .concat(),
    );

    assert_eq!(h.watch("s1").next().await, json!([row(OTHER), row(APP)]));
    assert_eq!(
        h.watch("empty").next().await,
        json!([]),
        "没有授权时也先推一份空列表"
    );
    assert_eq!(h.watch("revoked").next().await, json!([]), "撤销过的不列出");
}

#[tokio::test]
async fn 同一应用连着授权多次时按这段有效期里第一次授权排序() {
    let h = harness().await;
    // 两张卡同时开着、都选了「本对话允许」：APP 记了两次，排序取这段有效期里的第一次。
    h.session(
        "again",
        [
            permission_events("read-only"),
            vec![grant(APP), grant(OTHER), grant(APP)],
        ]
        .concat(),
    );
    // 撤销后再授权算新的一段，排到后面；OTHER 第二次授权不改变它的位置。
    h.session(
        "renewed",
        [
            permission_events("read-only"),
            vec![
                grant(APP),
                grant(OTHER),
                revoke(APP),
                grant(APP),
                grant(OTHER),
            ],
        ]
        .concat(),
    );

    assert_eq!(
        h.watch("again").next().await,
        json!([row(APP), row(OTHER)]),
        "重复授权不把它挪到后面"
    );
    assert_eq!(
        h.watch("renewed").next().await,
        json!([row(OTHER), row(APP)]),
        "撤销后再授权排到后面，重复授权不挪动"
    );
}

#[tokio::test]
async fn 选本对话允许后授权记录里带上应用名() {
    let Some(h) = harness_knowing(&[(APP, "编辑器")]).await else {
        return;
    };
    h.session("s1", permission_events("read-only"));
    h.grant_by_card("s1", "call-1", APP).await;

    let grants: Vec<Value> = h
        .events("s1")
        .iter()
        .filter(|event| event.kind == GRANT_RECORD)
        .map(|event| event.data.clone())
        .collect();
    assert_eq!(
        grants,
        vec![json!({ "bundle_id": APP, "name": "编辑器" })],
        "授权记录顺带存下审批卡上的显示名"
    );
    assert_eq!(
        verdict(&h.decide("s1", "call-2", APP).await),
        Verdict::Allow
    );
    session_shapes::check(h.dir.path());
}

#[tokio::test]
async fn 列表里的名字先取记录里的_再取插件认得的_最后退回包名() {
    let Some(h) = harness_knowing(&[(APP, "插件认得的名字"), (OTHER, "另一个应用")]).await
    else {
        return;
    };
    const UNKNOWN: &str = "com.example.Unknown";
    h.session(
        "s1",
        [
            permission_events("read-only"),
            vec![
                // 新记录：带名字，即便插件当下认得另一个名字也用记录里的。
                named_grant(APP, "记录里的名字"),
                // 旧记录（没有名字）：退到插件认得的名字。
                grant(OTHER),
                // 旧记录，插件也不认得：退到包名。
                grant(UNKNOWN),
            ],
        ]
        .concat(),
    );

    assert_eq!(
        h.watch("s1").next().await,
        json!([
            { "bundleId": APP, "name": "记录里的名字" },
            { "bundleId": OTHER, "name": "另一个应用" },
            { "bundleId": UNKNOWN, "name": UNKNOWN },
        ])
    );
    // 带名字的记录照样算授权。
    assert_eq!(
        verdict(&h.decide("s1", "call-1", APP).await),
        Verdict::Allow
    );
}

#[tokio::test]
async fn 审批卡上选本对话允许之后推新列表_始终允许的不列出() {
    let h = harness().await;
    h.session("s1", permission_events("read-only"));
    let mut watch = h.watch("s1");
    assert_eq!(watch.next().await, json!([]));

    // 「始终允许」写的是名单文件，不进本对话的列表。
    assert!(matches!(
        h.decide("s1", "call-1", APP).await,
        PreToolDecision::Ask { .. }
    ));
    h.choose_grant("call-1", APP, "always").await;

    h.grant_by_card("s1", "call-2", OTHER).await;
    assert_eq!(
        watch.next_change(&json!([])).await,
        json!([row(OTHER)]),
        "选「本对话允许」之后推新列表；「始终允许」的应用不在里面"
    );
    session_shapes::check(h.dir.path());
}

#[tokio::test]
async fn 撤销之后推新列表_再授权的排到最后() {
    let h = harness().await;
    h.session(
        "s1",
        [
            permission_events("read-only"),
            vec![grant(APP), grant(OTHER)],
        ]
        .concat(),
    );
    let mut watch = h.watch("s1");
    let first = watch.next().await;
    assert_eq!(first, json!([row(APP), row(OTHER)]));

    h.revoke("s1", APP).await.expect("撤销应当成功");
    let after_revoke = watch.next_change(&first).await;
    assert_eq!(after_revoke, json!([row(OTHER)]), "撤销之后推新列表");

    // 撤销后在审批卡上再选「本对话允许」：以这次授权的时间排，排到最后。
    h.grant_by_card("s1", "call-1", APP).await;
    assert_eq!(
        watch.next_change(&after_revoke).await,
        json!([row(OTHER), row(APP)])
    );
    session_shapes::check(h.dir.path());
}

#[tokio::test]
async fn 在一个对话里撤销不影响另一个对话() {
    let h = harness().await;
    for session in ["a", "b"] {
        h.session(
            session,
            [permission_events("read-only"), vec![grant(APP)]].concat(),
        );
    }

    h.revoke("a", APP).await.expect("撤销应当成功");

    assert_eq!(verdict(&h.decide("a", "call-1", APP).await), Verdict::Ask);
    assert_eq!(
        verdict(&h.decide("b", "call-1", APP).await),
        Verdict::Allow,
        "B 里的授权不受 A 的撤销影响"
    );
    assert_eq!(h.watch("a").next().await, json!([]));
    assert_eq!(h.watch("b").next().await, json!([row(APP)]));
    session_shapes::check(h.dir.path());
}

// ── 「始终允许」名单里的应用不在区块里 ─────────────────────

/// 在另一个对话的审批卡上对 `bundle_id` 选「始终允许」：名单是全局的，写的是名单文件，不是会话记录。
async fn always_allow_elsewhere(h: &Harness, call_id: &str, bundle_id: &str) {
    if h.engine.session("elsewhere").ok().flatten().is_none() {
        h.session("elsewhere", permission_events("read-only"));
    }
    assert!(
        matches!(
            h.decide("elsewhere", call_id, bundle_id).await,
            PreToolDecision::Ask { .. }
        ),
        "{bundle_id} 还不在名单里，另一个对话应当出卡"
    );
    h.choose_grant(call_id, bundle_id, "always").await;
}

#[tokio::test]
async fn 改成始终允许的应用不再列出_没有别的授权时推空列表() {
    let h = harness().await;
    h.session(
        "s1",
        [
            permission_events("read-only"),
            vec![grant(APP), grant(OTHER)],
        ]
        .concat(),
    );
    h.session(
        "only",
        [permission_events("read-only"), vec![grant(APP)]].concat(),
    );
    let mut both = h.watch("s1");
    let mut only = h.watch("only");
    let first = both.next().await;
    assert_eq!(first, json!([row(APP), row(OTHER)]));
    let only_first = only.next().await;
    assert_eq!(only_first, json!([row(APP)]));

    always_allow_elsewhere(&h, "call-1", APP).await;

    assert_eq!(
        both.next_change(&first).await,
        json!([row(OTHER)]),
        "名单变了要推新列表：始终允许的应用不在本对话的区块里"
    );
    assert_eq!(
        only.next_change(&only_first).await,
        json!([]),
        "没有别的授权时推空列表，区块消失"
    );
    // 之后才订阅的：名单里已有的，第一份就不列出。
    assert_eq!(h.watch("s1").next().await, json!([row(OTHER)]));
    // 判定照旧：名单里的应用直接放行。
    assert_eq!(
        verdict(&h.decide("s1", "call-2", APP).await),
        Verdict::Allow
    );
}

#[tokio::test]
async fn 从始终允许名单移除之后按原来的授权时间回到列表里() {
    let h = harness().await;
    h.session(
        "s1",
        [
            permission_events("read-only"),
            vec![grant(APP), grant(OTHER)],
        ]
        .concat(),
    );
    always_allow_elsewhere(&h, "call-1", APP).await;
    let mut watch = h.watch("s1");
    let first = watch.next().await;
    assert_eq!(first, json!([row(OTHER)]), "名单里的应用不列出");

    // 设置页移除（同界面发的 `ftaiComputerUse.revokeAppPermission`）。
    h.client
        .call(
            "ftaiComputerUse.revokeAppPermission",
            json!({ "bundleId": APP }),
        )
        .await
        .expect("从名单移除应当成功");

    assert_eq!(
        watch.next_change(&first).await,
        json!([row(APP), row(OTHER)]),
        "本对话授权还在：重新列出，按原来的授权时间排在 OTHER 前面"
    );
    assert_eq!(
        verdict(&h.decide("s1", "call-2", APP).await),
        Verdict::Allow,
        "本对话授权照常放行"
    );
}

// ── 分叉 ────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn 分叉继承授权与撤销记录_之后各管各的() {
    let h = harness().await;
    h.session(
        "parent",
        [
            permission_events("read-only"),
            vec![grant(APP), grant(OTHER), revoke(OTHER)],
        ]
        .concat(),
    );
    let at = h.events("parent").last().unwrap().seq;
    let child = ftai_agent::fork::fork(&h.engine, "parent", Some(at))
        .await
        .expect("分叉")
        .header()
        .id;
    let sibling = ftai_agent::fork::fork(&h.engine, "parent", Some(at))
        .await
        .expect("分叉")
        .header()
        .id;

    // 继承：分叉里 APP 仍允许，OTHER 是撤销过的。
    assert_eq!(h.watch(&child).next().await, json!([row(APP)]));
    assert_eq!(
        verdict(&h.decide(&child, "call-1", APP).await),
        Verdict::Allow
    );
    assert_eq!(
        verdict(&h.decide(&child, "call-2", OTHER).await),
        Verdict::Ask,
        "来源里撤销过的，分叉里同样要问"
    );

    // 在分叉里撤销：来源与另一个分叉不受影响。
    h.revoke(&child, APP).await.expect("撤销应当成功");
    assert_eq!(
        verdict(&h.decide(&child, "call-3", APP).await),
        Verdict::Ask
    );
    assert_eq!(
        verdict(&h.decide("parent", "call-1", APP).await),
        Verdict::Allow
    );
    assert_eq!(
        verdict(&h.decide(&sibling, "call-1", APP).await),
        Verdict::Allow
    );

    // 反过来：在来源里撤销，已分出去的不受影响。
    h.revoke("parent", APP).await.expect("撤销应当成功");
    assert_eq!(
        verdict(&h.decide("parent", "call-2", APP).await),
        Verdict::Ask
    );
    assert_eq!(
        verdict(&h.decide(&sibling, "call-2", APP).await),
        Verdict::Allow
    );
    assert_eq!(h.watch(&sibling).next().await, json!([row(APP)]));

    session_shapes::check(h.dir.path());
}

// ── 与界面一半的契约 ────────────────────────────────────────────────────────

/// 与界面一半共用的契约：根目录 `tests/computer-use-session-grants.test.ts` 读同一份文件。
const CONTRACT: &str = include_str!("fixtures/session-grants-contract.json");

#[tokio::test]
async fn 契约_按与界面共用的方法名与参数调用_推来的元素与契约相同() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    let (watch, revoke_call) = (&contract["watch"], &contract["revoke"]);
    let session = watch["params"]["sessionId"].as_str().unwrap();
    assert_eq!(
        revoke_call["params"]["sessionId"], session,
        "契约里两个方法说的是同一个会话"
    );
    let bundle_id = revoke_call["params"]["bundleId"].as_str().unwrap();
    assert_eq!(contract["item"]["bundleId"], bundle_id);

    let h = harness().await;
    h.session(
        session,
        [permission_events("read-only"), vec![grant(bundle_id)]].concat(),
    );

    let mut grants = h
        .client
        .watch(watch["method"].as_str().unwrap(), watch["params"].clone());
    let first = grants.next().await;
    assert_eq!(
        first,
        json!([contract["item"].clone()]),
        "元素的字段名与取值同契约"
    );

    h.client
        .call(
            revoke_call["method"].as_str().unwrap(),
            revoke_call["params"].clone(),
        )
        .await
        .expect("按契约的参数撤销应当成功");
    assert_eq!(grants.next_change(&first).await, json!([]));
    session_shapes::check(h.dir.path());
}
