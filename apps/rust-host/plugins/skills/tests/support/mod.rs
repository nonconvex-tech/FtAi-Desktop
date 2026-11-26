//! 服务层用例的共用部分：Agent 核心、出网插件与本插件组成的宿主（照 0.12 tests/service.test.ts 的 harness，
//! 注册表换成本插件自己的 `summaries` / `get`），宿主协议的客户端与写 Skill 的小工具。

#![allow(dead_code)]

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use ftai_agent::engine::Engine;
use ftai_agent::registry::{ToolRegistry, ToolResult};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{AgentRef, PreStep, PreStepDecision, PreStepPoint, ToolExecution};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_credentials_keyring::file::{Config as FileConfig, FileProvider};
use ftai_plugin_credentials_keyring::{CREDENTIALS, CredentialProvider};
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

/// 宿主协议的客户端：一次一个请求，或一条流。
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

    fn send(&mut self, method: &str, params: Value) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        self.to_host
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        id
    }

    async fn frame(&mut self) -> Value {
        let frame = tokio::time::timeout(Duration::from_secs(20), self.from_host.recv())
            .await
            .expect("remote frame timed out")
            .unwrap();
        serde_json::from_str(&frame).unwrap()
    }

    pub async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        self.send(method, params);
        let frame = self.frame().await;
        match frame.get("error") {
            Some(error) => Err(error.clone()),
            None => Ok(frame["result"].clone()),
        }
    }

    /// 开一条流，返回它的 id；之后用 [`Client::item`] 读。
    pub fn subscribe(&mut self, method: &str) -> u64 {
        self.send(method, Value::Null)
    }

    /// 流的下一项。
    pub async fn item(&mut self) -> Value {
        self.frame().await["item"].clone()
    }

    /// 在 `wait` 之内有没有新的一帧。
    pub async fn quiet_for(&mut self, wait: Duration) -> bool {
        tokio::time::timeout(wait, self.from_host.recv())
            .await
            .is_err()
    }
}

pub struct Options {
    pub builtin: bool,
}

impl Default for Options {
    fn default() -> Options {
        Options { builtin: true }
    }
}

pub struct Harness {
    pub dir: tempfile::TempDir,
    pub app: App,
    pub engine: Arc<Engine>,
    pub registry: Arc<ToolRegistry>,
    pub skills: Arc<FtaiSkills>,
    pub client: Client,
    /// 临时目录的真实路径（macOS 的 /var 是 /private/var 的链接，Skill 的路径都是真实路径）。
    pub home: PathBuf,
    pub user: PathBuf,
    pub state_path: PathBuf,
    pub builtin: PathBuf,
}

pub async fn harness(options: Options) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let home = std::fs::canonicalize(dir.path()).unwrap();
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    // 出网插件要凭据服务（代理密码）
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
    let builtin = home.join("builtin");
    let state_path = home.join(".host").join("skills.json");
    let mut config = json!({
        "ftaiHome": home.join(".ftai"),
        "agentsHome": home.join(".agents"),
        "statePath": state_path,
    });
    if options.builtin {
        config["builtinDir"] = json!(builtin);
    }
    app.compose(&[
        ("agent", Value::Null),
        (
            "network",
            json!({ "configPath": home.join("fetch-proxy.json") }),
        ),
        ("skills", config),
    ])
    .unwrap();
    for plugin in ["agent", "network", "skills"] {
        assert_eq!(
            app.settled(plugin).await.unwrap(),
            PluginStatus::Active,
            "{plugin}"
        );
    }
    let engine = app.context().get(ENGINE).unwrap();
    let registry = engine.registry().clone();
    let skills = app.context().get(FTAI_SKILLS).unwrap();
    Harness {
        dir,
        app,
        engine,
        registry,
        skills,
        client: Client::connect(remote),
        user: home.join(".ftai").join("skills"),
        state_path,
        builtin,
        home,
    }
}

impl Harness {
    pub async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        self.client
            .call(&format!("ftaiSkills.{method}"), params)
            .await
    }

    /// 管理页的列表。
    pub async fn list(&mut self, cwd: Option<&Path>) -> Value {
        let params = match cwd {
            Some(cwd) => json!({ "cwd": cwd }),
            None => json!({}),
        };
        self.call("list", params).await.unwrap()
    }

    /// 模型与 `/<name>` 看得到的名字（0.12 注册表的 `list`）。
    pub async fn names(&self, cwd: Option<&Path>) -> Vec<String> {
        self.skills
            .summaries(cwd)
            .await
            .into_iter()
            .map(|summary| summary.name)
            .collect()
    }

    pub fn state(&self) -> Value {
        serde_json::from_str(&std::fs::read_to_string(&self.state_path).unwrap()).unwrap()
    }

    /// 建一个会话（工作目录 `cwd`），写进给定的事件。
    pub fn session(&self, id: &str, cwd: &Path, events: Vec<Event>) {
        let store = SessionStore::new(&self.home);
        let mut writer = store
            .create_writer(Header::new(id, now_millis(), Some(&cwd.to_string_lossy())))
            .unwrap();
        if !events.is_empty() {
            writer.append(events).unwrap();
        }
    }

    /// 跑一次 `agent/pre-step`：内层默认交出认领的输入。
    pub async fn pre_step(&self, session: &str, cwd: &Path, claimed: Vec<Value>) -> Vec<Value> {
        let input = PreStep {
            agent: AgentRef {
                id: session.into(),
                cwd: Some(cwd.to_string_lossy().into_owned()),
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

    /// 以会话 `session`（工作目录 `cwd`）的身份调 `skill` 工具。
    pub async fn load(&self, session: &str, cwd: &Path, name: &str) -> ToolResult {
        self.load_raw(session, cwd, &json!({ "name": name }).to_string())
            .await
    }

    /// 用原始参数文本调 `skill` 工具（测 JSON 语法错误与 schema 校验）。
    pub async fn load_raw(&self, session: &str, cwd: &Path, raw_args: &str) -> ToolResult {
        let tool = self
            .registry
            .view(session)
            .into_iter()
            .find(|tool| tool.schema.name == "skill")
            .expect("skill is registered");
        let exec = ToolExecution {
            root_call_id: None,
            token: "token".into(),
            call_id: "call".into(),
            name: "skill".into(),
            arguments: raw_args.into(),
            agent: AgentRef {
                id: session.into(),
                cwd: Some(cwd.to_string_lossy().into_owned()),
            },
            model: None,
        };
        tool.executor.execute(exec, cwd.to_path_buf()).await
    }
}

/// 一条用户输入（v4 的 Message，来源 user）。
pub fn user_input(text: &str) -> Value {
    ftai_agent::prompt::user_message(text, json!({ "kind": "user" }))
}

/// 写一个 Skill：`<root>/<dir>/SKILL.md`，返回 SKILL.md 的路径。
pub fn write_skill(root: &Path, dir: &str, description: &str, body: &str) -> PathBuf {
    std::fs::create_dir_all(root.join(dir)).unwrap();
    let path = root.join(dir).join("SKILL.md");
    std::fs::write(
        &path,
        format!("---\nname: {dir}\ndescription: {description}\n---\n\n{body}\n"),
    )
    .unwrap();
    path
}

/// 同 [`write_skill`]，描述与正文用默认的。
pub fn skill(root: &Path, dir: &str) -> PathBuf {
    write_skill(root, dir, &format!("{dir} description"), "Body.")
}

/// 一个带 `.git` 的项目目录。
pub fn repo(home: &Path, name: &str) -> PathBuf {
    let repo = home.join(name);
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    repo
}

pub fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// 等一个条件成立（10 秒）。
pub async fn wait_until(what: &str, mut condition: impl AsyncFnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !condition().await {
        assert!(tokio::time::Instant::now() < deadline, "timed out: {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
