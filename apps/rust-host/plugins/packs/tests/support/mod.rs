//! 服务层用例的共用部分（照 0.12 tests/service.test.ts 的 harness）：Agent 核心、凭据文件、出网插件，真的 skills、mcp 两个插件
//! 加本插件组成的宿主；MCP 服务器不起进程（`startServers: false`），只看登记。

#![allow(dead_code)]

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use ftai_agent::engine::Engine;
use ftai_agent::registry::{ToolRegistry, ToolResult};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{
    AgentRef, PreStep, PreStepDecision, PreStepPoint, PreToolDecision, ToolExecution,
    ToolsPreExecute,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_credentials_keyring::{CREDENTIALS, CredentialProvider};
use ftai_plugin_packs::{FTAI_PACKS, FtaiPacks};
use ftai_plugin_skills::{FTAI_SKILLS, FtaiSkills};
use ftai_remote::{REMOTE, Remote, serve_connection};
use ftai_session::{Event, Header, SessionStore, now_millis};
use serde_json::{Value, json};
use tokio::sync::mpsc;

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

/// 宿主协议的客户端：一次一个请求。
pub struct Client {
    next_id: u64,
    to_host: mpsc::UnboundedSender<String>,
    from_host: mpsc::UnboundedReceiver<String>,
}

impl Client {
    fn connect(remote: Arc<Remote>) -> Client {
        let (to_host, incoming) = mpsc::unbounded_channel();
        let (outgoing, from_host) = mpsc::unbounded_channel();
        tokio::spawn(serve_connection(remote, Lines(incoming), outgoing));
        Client {
            next_id: 1,
            to_host,
            from_host,
        }
    }

    pub async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.next_id;
        self.next_id += 1;
        self.to_host
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        let frame = tokio::time::timeout(Duration::from_secs(20), self.from_host.recv())
            .await
            .expect("remote call timed out")
            .unwrap();
        let frame: Value = serde_json::from_str(&frame).unwrap();
        match frame.get("error") {
            Some(error) => Err(error.clone()),
            None => Ok(frame["result"].clone()),
        }
    }
}

#[derive(Default)]
pub struct Options {
    /// `packs.json` 的原文。
    pub packs_json: Option<String>,
    /// 内置能力包用应用自带的（apps/rust-host/builtin/packs：documents、stock-card）；否则没有内置的。
    pub builtin: bool,
}

pub struct Harness {
    pub dir: tempfile::TempDir,
    pub app: App,
    pub engine: Arc<Engine>,
    pub registry: Arc<ToolRegistry>,
    pub packs: Arc<FtaiPacks>,
    pub skills: Arc<FtaiSkills>,
    pub client: Client,
    pub home: PathBuf,
    pub ftai_home: PathBuf,
    pub packs_path: PathBuf,
    pub mcp_path: PathBuf,
}

/// 应用自带的内置能力包（apps/rust-host/builtin/packs）。
pub fn bundled_packs() -> PathBuf {
    [env!("CARGO_MANIFEST_DIR"), "../../builtin/packs"]
        .iter()
        .collect()
}

pub async fn harness(options: Options) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let home = std::fs::canonicalize(dir.path()).unwrap();
    let ftai_home = home.join(".ftai");
    let packs_path = home.join(".host").join("packs.json");
    let mcp_path = home.join(".host").join("mcp.json");
    if let Some(text) = &options.packs_json {
        std::fs::create_dir_all(packs_path.parent().unwrap()).unwrap();
        std::fs::write(&packs_path, text).unwrap();
    }
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    let credentials: Arc<dyn CredentialProvider> = Arc::new(FileProvider::new(
        app.context().clone(),
        FileConfig {
            home: home.clone(),
            path: None,
        },
        Arc::new(|_| None),
    ));
    app.context().provide(CREDENTIALS, credentials).unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.clone(),
        agents_home: home.join("agents-home"),
        default_cwd: home.clone(),
        http: reqwest::Client::new(),
    }))
    .unwrap();
    app.register(ftai_plugin_network::plugin()).unwrap();
    app.register(ftai_plugin_skills::plugin()).unwrap();
    app.register(ftai_plugin_mcp::plugin()).unwrap();
    app.register(ftai_plugin_packs::plugin()).unwrap();
    let mut packs = json!({
        "ftaiHome": ftai_home,
        "statePath": packs_path,
    });
    if options.builtin {
        packs["builtinDir"] = json!(bundled_packs());
    }
    app.compose(&[
        ("agent", Value::Null),
        (
            "network",
            json!({ "configPath": home.join("fetch-proxy.json") }),
        ),
        (
            "skills",
            json!({
                "ftaiHome": ftai_home,
                "agentsHome": home.join(".agents"),
                "statePath": home.join(".host").join("skills.json"),
            }),
        ),
        (
            "mcp",
            json!({ "configPath": mcp_path, "startServers": false }),
        ),
        ("packs", packs),
    ])
    .unwrap();
    for plugin in ["agent", "network", "skills", "mcp", "packs"] {
        assert_eq!(
            app.settled(plugin).await.unwrap(),
            PluginStatus::Active,
            "{plugin}"
        );
    }
    let engine = app.context().get(ENGINE).unwrap();
    let registry = engine.registry().clone();
    let harness = Harness {
        dir,
        engine,
        registry,
        packs: app.context().get(FTAI_PACKS).unwrap(),
        skills: app.context().get(FTAI_SKILLS).unwrap(),
        client: Client::connect(remote),
        app,
        home,
        ftai_home,
        packs_path,
        mcp_path,
    };
    // 启动时的第一次读在后台：列一次，等它读完
    let _ = harness.packs.list().await;
    harness
}

impl Harness {
    pub async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        self.client.call(method, params).await
    }

    /// 模型看得到的 Skill：`<名字>:<来源>`。
    pub async fn skill_names(&self) -> Vec<String> {
        self.skills
            .summaries(None)
            .await
            .into_iter()
            .map(|summary| format!("{}:{}", summary.name, summary.scope.as_str()))
            .collect()
    }

    /// MCP 的列表：`<名字>@<能力包>:<on|off>`。
    pub async fn servers(&mut self) -> Vec<String> {
        let list = self.call("ftaiMcp.list", Value::Null).await.unwrap();
        list.as_array()
            .unwrap()
            .iter()
            .map(|server| {
                let state = if server["state"] == "disabled" {
                    "off"
                } else {
                    "on"
                };
                format!(
                    "{}@{}:{state}",
                    server["name"].as_str().unwrap(),
                    server["pack"].as_str().unwrap_or_default()
                )
            })
            .collect()
    }

    pub fn packs_json(&self) -> Value {
        serde_json::from_str(&std::fs::read_to_string(&self.packs_path).unwrap()).unwrap()
    }

    /// 以会话 `s1` 的身份直接执行一个工具（不经审批）。
    pub async fn execute(&self, name: &str, args: Value) -> ToolResult {
        self.execute_raw(name, &args.to_string()).await
    }

    /// 用原始参数文本直接执行一个工具（测 JSON 语法错误与 schema 校验）。
    pub async fn execute_raw(&self, name: &str, raw_args: &str) -> ToolResult {
        let tool = self
            .registry
            .view("s1")
            .into_iter()
            .find(|tool| tool.schema.name == name)
            .unwrap_or_else(|| panic!("{name} is not registered"));
        let mut execution = exec(name, &Value::Null);
        execution.arguments = raw_args.into();
        tool.executor.execute(execution, self.home.clone()).await
    }

    /// `tools/pre-execute` 的结论（内层默认放行）。
    pub async fn decide(&self, name: &str, args: Value) -> PreToolDecision {
        self.app
            .context()
            .waterfall::<ToolsPreExecute, _, _>(exec(name, &args), |_| async {
                PreToolDecision::Allow
            })
            .await
    }

    /// 建会话 `s1`，记下它的权限档位与两个开关，同新会话写下的三条。
    pub fn session(&self, preset: &str) {
        let store = SessionStore::new(&self.home);
        let cwd = self.home.to_string_lossy().into_owned();
        let mut writer = store
            .create_writer(Header::new("s1", now_millis(), Some(&cwd)))
            .unwrap();
        let (mode, policy) = match preset {
            "read-only" => ("read-only", "ask"),
            "workspace-write" | "guardian" => ("workspace-write", "ask"),
            "danger-full-access" => ("danger-full-access", "never"),
            other => panic!("unknown preset {other}"),
        };
        writer
            .append(vec![
                Event::new("permission/preset", json!({ "preset": preset })),
                Event::new("sandbox/mode", json!({ "mode": mode })),
                Event::new("approval/policy", json!({ "policy": policy })),
            ])
            .unwrap();
    }

    /// 跑一次 `agent/pre-step`：内层默认交出认领的输入。
    pub async fn pre_step(&self, claimed: Vec<Value>) -> Vec<Value> {
        let input = PreStep {
            agent: AgentRef {
                id: "s1".into(),
                cwd: Some(self.home.to_string_lossy().into_owned()),
            },
            turn: 1,
            step: 1,
            claimed,
        };
        let decision = self
            .app
            .context()
            .waterfall::<PreStepPoint, _, _>(input, |input: PreStep| async move {
                PreStepDecision::Enter {
                    messages: input.claimed,
                }
            })
            .await;
        match decision {
            PreStepDecision::Enter { messages } => messages,
            PreStepDecision::Reject => panic!("the step was rejected"),
        }
    }
}

fn exec(name: &str, args: &Value) -> ToolExecution {
    ToolExecution {
        root_call_id: None,
        token: "token".into(),
        call_id: "call".into(),
        name: name.into(),
        arguments: args.to_string(),
        agent: AgentRef {
            id: "s1".into(),
            cwd: None,
        },
        model: None,
    }
}

/// 写一个能力包：一个 Skill、一个 MCP 服务器（命令不存在，只看登记）。
pub fn write_pack(root: &Path, name: &str, version: &str, skill: Option<&str>) -> PathBuf {
    let skill = skill.map_or_else(|| format!("{name}-skill"), str::to_owned);
    std::fs::create_dir_all(root.join(".ftai-plugin")).unwrap();
    std::fs::write(
        root.join(".ftai-plugin/plugin.json"),
        json!({ "name": name, "version": version, "interface": { "displayName": format!("{name} pack") } })
            .to_string(),
    )
    .unwrap();
    std::fs::create_dir_all(root.join("skills").join(&skill)).unwrap();
    std::fs::write(
        root.join("skills").join(&skill).join("SKILL.md"),
        format!("---\nname: {skill}\ndescription: {skill} description\n---\n\nBody.\n"),
    )
    .unwrap();
    std::fs::write(
        root.join(".mcp.json"),
        json!({ "mcpServers": { format!("{name}-server"): { "command": "ftai-missing-binary" } } })
            .to_string(),
    )
    .unwrap();
    root.to_path_buf()
}

/// 一个临时目录（真实路径），随返回的句柄删除。
pub fn temp() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    (dir, root)
}

pub fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}
