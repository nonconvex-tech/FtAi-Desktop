//! Chrome 扩展开不开放跟随能力键 `@ftai/browser-extension` 的可用性（`ftai_ext::availability`），不再读配置里的构建开关：
//! 可用性翻转时，注册的工具在内置套与 Chrome 套之间整套替换（`browser_dialog` 只在可用时存在），`tool:browser` 段随之变化，
//! 子 agent 的工具禁用名单同步换成当前那一套。
//!
//! 可用性的提供方是测试里的一份内存实现，只经公开的 trait 与服务键接入。

use std::sync::Arc;
use std::time::Duration;

use ftai_agent::registry::{Assemble, ToolRegistry};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::availability::{AvailabilityService, CAPABILITY_AVAILABILITY};
use ftai_ext::{AgentRef, PreAssemble, PreAssemblePoint};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_browser::result::definitions;
use ftai_remote::{REMOTE, Remote};
use ftai_session::{Event, Header, SessionStore, now_millis};
use serde_json::{Value, json};
use tokio::sync::watch;

const KEY: &str = "@ftai/browser-extension";

/// 内存里的可用性：只有 `KEY` 一个开关，其余键不可用。
struct Switchable(watch::Sender<bool>);

impl AvailabilityService for Switchable {
    fn subscribe(&self, key: &str) -> watch::Receiver<bool> {
        if key == KEY {
            self.0.subscribe()
        } else {
            watch::channel(false).1
        }
    }
}

struct Harness {
    _dir: tempfile::TempDir,
    home: std::path::PathBuf,
    app: App,
    registry: Arc<ToolRegistry>,
    available: Option<Arc<Switchable>>,
}

/// 起 agent 与 browser 插件；`initial` 为 None 时不提供可用性服务。
async fn harness(initial: Option<bool>) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let home = std::fs::canonicalize(dir.path()).unwrap();
    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    let available = initial.map(|value| {
        let switchable = Arc::new(Switchable(watch::Sender::new(value)));
        app.context()
            .provide(
                CAPABILITY_AVAILABILITY,
                switchable.clone() as Arc<dyn AvailabilityService>,
            )
            .unwrap();
        switchable
    });
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.clone(),
        agents_home: home.join("agents-home"),
        default_cwd: home.clone(),
        http: reqwest::Client::new(),
    }))
    .unwrap();
    app.register(ftai_plugin_browser::plugin()).unwrap();
    let composition = vec![
        ("agent", Value::Null),
        (
            "browser",
            json!({ "sitePermissionsPath": home.join("sites.json") }),
        ),
    ];
    app.compose(&composition).unwrap();
    for (plugin, _) in composition {
        assert_eq!(
            app.settled(plugin).await.unwrap(),
            PluginStatus::Active,
            "{plugin}"
        );
    }
    let registry = app.context().get(ENGINE).unwrap().registry().clone();
    settle().await;
    Harness {
        _dir: dir,
        home,
        app,
        registry,
        available,
    }
}

async fn settle() {
    tokio::time::sleep(Duration::from_millis(80)).await;
}

/// browser.json 里一套工具的名字（排好序）。
fn names_of(set: &[Value]) -> Vec<String> {
    let mut names: Vec<String> = set
        .iter()
        .map(|schema| schema["name"].as_str().unwrap().to_owned())
        .collect();
    names.sort();
    names
}

impl Harness {
    fn set(&self, available: bool) {
        self.available
            .as_ref()
            .expect("the availability service is provided")
            .0
            .send_replace(available);
    }

    /// 这个 agent 看得到的 browser_* 工具名（排好序）。
    fn browser_tools(&self, agent: &str) -> Vec<String> {
        let mut names: Vec<String> = self
            .registry
            .view(agent)
            .iter()
            .map(|tool| tool.schema.name.clone())
            .filter(|name| name.starts_with("browser_"))
            .collect();
        names.sort();
        names
    }

    /// 注册的 browser_open 的参数 schema（两套里它的 `browser` 取值不同）。
    fn open_schema(&self) -> Value {
        let tool = self
            .registry
            .view("not-assembled")
            .into_iter()
            .find(|tool| tool.schema.name == "browser_open")
            .expect("browser_open is registered");
        serde_json::to_value(&tool.schema).unwrap()
    }

    /// 主对话这一步的系统提示（含 tool:browser 段）。
    fn system_prompt(&self, agent: &str) -> String {
        let toolset = self.registry.toolset(agent);
        let events: Vec<Event> = Vec::new();
        self.registry.system_prompt(&Assemble {
            session_id: agent,
            cwd: &self.home,
            events: &events,
            tools: &toolset.resident,
            deferred: &toolset.deferred,
        })
    }

    fn session(&self, id: &str, extra: Vec<Event>) {
        let store = SessionStore::new(&self.home);
        let cwd = self.home.to_string_lossy().into_owned();
        let mut writer = store
            .create_writer(Header::new(id, now_millis(), Some(&cwd)))
            .unwrap();
        let mut events = extra;
        events.push(Event::new("turn/start", json!({ "turn": 1 })));
        writer.append(events).unwrap();
    }

    async fn pre_assemble(&self, agent: &str) {
        self.app
            .context()
            .emit::<PreAssemblePoint>(PreAssemble {
                agent: AgentRef {
                    id: agent.into(),
                    cwd: None,
                },
                turn: 1,
                step: 1,
            })
            .await;
    }
}

fn builtin() -> Vec<String> {
    names_of(&definitions().tools.builtin)
}

fn chrome() -> Vec<String> {
    names_of(&definitions().tools.chrome)
}

fn schema_in(set: &[Value], name: &str) -> Value {
    set.iter()
        .find(|schema| schema["name"] == name)
        .cloned()
        .unwrap()
}

/// 可用性翻转：开 → Chrome 套（含 browser_dialog，browser_open 的 schema 是 Chrome 那份）；关 → 内置套；再开又回到 Chrome 套。
/// 不重启宿主、不重新组合插件。
#[tokio::test]
async fn the_tool_set_is_replaced_whenever_the_availability_flips() {
    let h = harness(Some(false)).await;
    assert_eq!(h.browser_tools("main"), builtin());
    assert!(
        !h.browser_tools("main")
            .contains(&"browser_dialog".to_owned())
    );

    h.set(true);
    settle().await;
    assert_eq!(h.browser_tools("main"), chrome());
    assert!(
        h.browser_tools("main")
            .contains(&"browser_dialog".to_owned())
    );
    let chrome_open: ftai_ext::ToolSchema =
        serde_json::from_value(schema_in(&definitions().tools.chrome, "browser_open")).unwrap();
    assert_eq!(h.open_schema(), serde_json::to_value(&chrome_open).unwrap());

    h.set(false);
    settle().await;
    assert_eq!(h.browser_tools("main"), builtin());
    let builtin_open: ftai_ext::ToolSchema =
        serde_json::from_value(schema_in(&definitions().tools.builtin, "browser_open")).unwrap();
    assert_eq!(
        h.open_schema(),
        serde_json::to_value(&builtin_open).unwrap()
    );

    h.set(true);
    settle().await;
    assert_eq!(h.browser_tools("main"), chrome());
}

/// 一开始就可用：起来就是 Chrome 套。
#[tokio::test]
async fn available_from_the_start_registers_the_chrome_set() {
    let h = harness(Some(true)).await;
    assert_eq!(h.browser_tools("main"), chrome());
}

/// `tool:browser` 段随之变化：可用时是带 Chrome 的那段（提到 browser_dialog），不可用时是内置那段（不提 browser_dialog）。
#[tokio::test]
async fn the_browser_section_follows_the_availability() {
    let prompts = &definitions().prompts;
    let h = harness(Some(false)).await;
    let prompt = h.system_prompt("main");
    assert!(prompt.contains(prompts.namespace.as_str()), "{prompt}");
    assert!(!prompt.contains("browser_dialog"), "{prompt}");

    h.set(true);
    settle().await;
    let prompt = h.system_prompt("main");
    assert!(
        prompt.contains(prompts.namespace_with_chrome.as_str()),
        "{prompt}"
    );

    h.set(false);
    settle().await;
    let prompt = h.system_prompt("main");
    assert!(prompt.contains(prompts.namespace.as_str()), "{prompt}");
    assert!(!prompt.contains("browser_dialog"), "{prompt}");
}

/// 子 agent 的工具禁用名单同步：可用性翻转之后的下一步组装，子 agent 照样一个 browser_* 都看不到（包括新出现的
/// browser_dialog），主对话看得到当前那一套。
#[tokio::test]
async fn subagents_hide_whichever_set_is_current() {
    let h = harness(Some(false)).await;
    h.session("main", Vec::new());
    h.session(
        "sub",
        vec![Event::new(
            "subagent/descriptor",
            json!({ "version": 1, "mode": "continuable", "provider": "spawn", "label": "x" }),
        )],
    );
    for agent in ["main", "sub"] {
        h.pre_assemble(agent).await;
    }
    assert_eq!(h.browser_tools("sub"), Vec::<String>::new());

    h.set(true);
    settle().await;
    for agent in ["main", "sub"] {
        h.pre_assemble(agent).await;
    }
    assert_eq!(h.browser_tools("main"), chrome());
    assert_eq!(
        h.browser_tools("sub"),
        Vec::<String>::new(),
        "the sub-agent must not see the Chrome set either"
    );

    h.set(false);
    settle().await;
    for agent in ["main", "sub"] {
        h.pre_assemble(agent).await;
    }
    assert_eq!(h.browser_tools("main"), builtin());
    assert_eq!(h.browser_tools("sub"), Vec::<String>::new());
}

/// 宿主没提供可用性服务时按不可用，注册内置套、没有 browser_dialog。
#[tokio::test]
async fn without_the_service_the_builtin_set_is_registered() {
    let h = harness(None).await;
    assert_eq!(h.browser_tools("main"), builtin());
}
