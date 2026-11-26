//! 导入写入的宿主服务的内存实现（同 0.12 测试的 `helpers.ts`），以及按台账跑几类、收集每一项结果的小工具。各插件自己的读写由
//! 插件的单测覆盖。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use ftai_agent::attachments::AttachmentStore;
use ftai_plugin_ftai_account::types::LegacyTokenImport;
use ftai_plugin_host::SetEnabledError;
use ftai_plugin_importer::ledger::{Ledger, UnitRecord};
use ftai_plugin_importer::runner::{ImportStep, RunOptions, run_import};
use ftai_plugin_importer::targets::{
    Account, DataSources, InstalledPack, LegacyDesktop, ListedSkill, Mcp, Memory, Packs, Plugins,
    ProviderRoutes, ScheduledTask, Schedules, Skills, Targets, Workspaces,
};
use ftai_plugin_importer::types::{ImportStatus, UnitStatus};
use ftai_plugin_mcp::oauth::{LegacyOAuthGrant, LegacyOAuthImport};
use ftai_plugin_providers::CreateError;
use ftai_plugin_providers::profile::Profile;
use ftai_plugin_schedule::service::Failure;
use ftai_plugin_workspace_changes::WorkspaceChanges;
use ftai_remote::RemoteError;
use ftai_session::SessionStore;
use futures::FutureExt;
use futures::future::BoxFuture;
use indexmap::IndexMap;
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

/// ftai-account：`user_id` 是当前登录者，`tokens` 记下交来的令牌，`token_answer` 是它的结论。
pub struct MemoryAccount {
    pub user_id: Mutex<Option<String>>,
    pub tokens: Mutex<Vec<String>>,
    pub token_answer: Mutex<LegacyTokenImport>,
    /// 发出的埋点：事件名与属性。
    pub tracked: Mutex<Vec<(String, Map<String, Value>)>>,
}

impl Default for MemoryAccount {
    fn default() -> Self {
        MemoryAccount {
            user_id: Mutex::new(None),
            tokens: Mutex::new(Vec::new()),
            token_answer: Mutex::new(LegacyTokenImport::Imported),
            tracked: Mutex::new(Vec::new()),
        }
    }
}

impl Account for MemoryAccount {
    fn restored(&self) -> BoxFuture<'_, ()> {
        async {}.boxed()
    }

    fn current_user_id(&self) -> Option<String> {
        self.user_id.lock().unwrap().clone()
    }

    fn track(&self, event: &str, properties: Map<String, Value>) {
        self.tracked
            .lock()
            .unwrap()
            .push((event.to_owned(), properties));
    }

    fn import_legacy_token<'a>(
        &'a self,
        token: &'a str,
    ) -> BoxFuture<'a, Result<LegacyTokenImport, RemoteError>> {
        self.tokens.lock().unwrap().push(token.to_owned());
        let answer = *self.token_answer.lock().unwrap();
        async move { Ok(answer) }.boxed()
    }
}

/// 宿主入口的旧版本机数据：`token` 是旧正式版保存的登录令牌，`reads` 数读了几次。
#[derive(Default)]
pub struct MemoryLegacyDesktop {
    pub token: Mutex<Option<String>>,
    pub reads: AtomicUsize,
}

impl LegacyDesktop for MemoryLegacyDesktop {
    fn read_user_token(&self) -> BoxFuture<'_, anyhow::Result<Option<String>>> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        let token = self.token.lock().unwrap().clone();
        async move { Ok(token) }.boxed()
    }
}

/// 数据源插件的凭据方法：`configured` 是钥匙串里已有的字段，`saved` 记下写入。
#[derive(Default)]
pub struct MemoryDataSources {
    pub configured: Mutex<HashMap<String, Vec<String>>>,
    pub saved: Mutex<Vec<(String, BTreeMap<String, String>)>>,
}

impl DataSources for MemoryDataSources {
    fn configured_fields<'a>(
        &'a self,
        source_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<String>, RemoteError>> {
        let valid = source_id
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
            && source_id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
        let result = if valid {
            Ok(self
                .configured
                .lock()
                .unwrap()
                .get(source_id)
                .cloned()
                .unwrap_or_default())
        } else {
            Err(RemoteError::new(
                "ftai-data-sources/invalid-argument",
                "invalid source id",
            ))
        };
        async move { result }.boxed()
    }

    fn set_credentials<'a>(
        &'a self,
        source_id: &'a str,
        values: BTreeMap<String, String>,
    ) -> BoxFuture<'a, Result<(), RemoteError>> {
        self.saved
            .lock()
            .unwrap()
            .push((source_id.to_owned(), values));
        async { Ok(()) }.boxed()
    }
}

/// 新版 MCP 插件认的服务器字段：`add` 同插件一样拒绝别的（`ftai-mcp/invalid-config`），导入器得先把它们去掉。
const MCP_FIELDS: [&str; 20] = [
    "enabled",
    "startup_timeout_sec",
    "startup_timeout_ms",
    "tool_timeout_sec",
    "default_tools_approval_mode",
    "enabled_tools",
    "disabled_tools",
    "tools",
    "scopes",
    "command",
    "args",
    "env",
    "env_vars",
    "cwd",
    "url",
    "bearer_token_env_var",
    "http_headers",
    "env_http_headers",
    "oauth",
    "oauth_resource",
];

/// 记忆、能力包、Skill、MCP 插件导入时用到的方法，状态记在内存里。
pub struct ConfigPlugins {
    pub memory_enabled: Mutex<bool>,
    pub packs: Mutex<Vec<InstalledPack>>,
    pub disabled_packs: Mutex<BTreeSet<String>>,
    pub skills: Mutex<Vec<ListedSkill>>,
    pub disabled_skills: Mutex<BTreeSet<String>>,
    pub servers: Mutex<IndexMap<String, Value>>,
}

impl Default for ConfigPlugins {
    fn default() -> Self {
        ConfigPlugins {
            memory_enabled: Mutex::new(true),
            packs: Mutex::new(Vec::new()),
            disabled_packs: Mutex::new(BTreeSet::new()),
            skills: Mutex::new(Vec::new()),
            disabled_skills: Mutex::new(BTreeSet::new()),
            servers: Mutex::new(IndexMap::new()),
        }
    }
}

impl ConfigPlugins {
    pub fn add_pack(&self, id: &str, namespace: &str) {
        self.packs.lock().unwrap().push(InstalledPack {
            id: id.into(),
            namespace: namespace.into(),
        });
    }

    pub fn add_skill(&self, id: &str, name: &str) {
        self.skills.lock().unwrap().push(ListedSkill {
            id: id.into(),
            name: name.into(),
        });
    }
}

fn toggle(set: &Mutex<BTreeSet<String>>, id: &str, enabled: bool) {
    let mut set = set.lock().unwrap();
    if enabled {
        set.remove(id);
    } else {
        set.insert(id.to_owned());
    }
}

impl Memory for ConfigPlugins {
    fn set_enabled(&self, enabled: bool) -> BoxFuture<'_, Result<(), RemoteError>> {
        *self.memory_enabled.lock().unwrap() = enabled;
        async { Ok(()) }.boxed()
    }
}

impl Packs for ConfigPlugins {
    fn list(&self) -> BoxFuture<'_, Result<Vec<InstalledPack>, RemoteError>> {
        let packs = self.packs.lock().unwrap().clone();
        async move { Ok(packs) }.boxed()
    }

    fn set_enabled<'a>(
        &'a self,
        id: &'a str,
        enabled: bool,
    ) -> BoxFuture<'a, Result<(), RemoteError>> {
        toggle(&self.disabled_packs, id, enabled);
        async { Ok(()) }.boxed()
    }
}

impl Skills for ConfigPlugins {
    fn list(&self) -> BoxFuture<'_, Vec<ListedSkill>> {
        let skills = self.skills.lock().unwrap().clone();
        async move { skills }.boxed()
    }

    fn set_enabled<'a>(
        &'a self,
        id: &'a str,
        enabled: bool,
    ) -> BoxFuture<'a, Result<(), RemoteError>> {
        toggle(&self.disabled_skills, id, enabled);
        async { Ok(()) }.boxed()
    }
}

impl Mcp for ConfigPlugins {
    fn list(&self) -> BoxFuture<'_, Result<Vec<Value>, RemoteError>> {
        let servers: Vec<Value> = self
            .servers
            .lock()
            .unwrap()
            .iter()
            .map(|(name, config)| json!({ "name": name, "config": config }))
            .collect();
        async move { Ok(servers) }.boxed()
    }

    fn add<'a>(
        &'a self,
        name: &'a str,
        config: &'a Value,
    ) -> BoxFuture<'a, Result<(), RemoteError>> {
        let unknown = config
            .as_object()
            .unwrap()
            .keys()
            .find(|key| !MCP_FIELDS.contains(&key.as_str()));
        let result = match unknown {
            Some(field) => Err(RemoteError::new(
                "ftai-mcp/invalid-config",
                format!("unknown field `{field}`"),
            )),
            None => {
                self.servers
                    .lock()
                    .unwrap()
                    .insert(name.to_owned(), config.clone());
                Ok(())
            }
        };
        async move { result }.boxed()
    }

    fn import_legacy_oauth<'a>(
        &'a self,
        _name: &'a str,
        _grant: &'a LegacyOAuthGrant,
    ) -> BoxFuture<'a, Result<LegacyOAuthImport, RemoteError>> {
        async { Ok(LegacyOAuthImport::NoServer) }.boxed()
    }
}

/// 工作区登记：按目录建（同一目录取回已有的），id 按顺序起；目录不在时同插件报 `workspace/invalid-path`。
#[derive(Default)]
pub struct MemoryWorkspaces {
    /// 目录、名字与 id，按建的顺序。
    pub created: Mutex<Vec<(String, Option<String>, String)>>,
    /// 工作区 id → 挂上的会话（新挂的在前）。
    pub sessions: Mutex<IndexMap<String, Vec<String>>>,
    pub archived: Mutex<Vec<String>>,
    pub pinned: Mutex<Vec<String>>,
}

impl MemoryWorkspaces {
    /// 目录对应的工作区 id（按真实路径认）。
    fn id_of(&self, path: &str) -> Option<String> {
        let canonical = std::fs::canonicalize(path).ok()?;
        self.created
            .lock()
            .unwrap()
            .iter()
            .find(|(existing, _, _)| {
                std::fs::canonicalize(existing).ok().as_ref() == Some(&canonical)
            })
            .map(|(_, _, id)| id.clone())
    }

    /// 建的工作区的名字（没给时取目录名）与挂上的会话，按新建的在前。
    pub fn list(&self) -> Vec<(String, Vec<String>)> {
        let sessions = self.sessions.lock().unwrap();
        self.created
            .lock()
            .unwrap()
            .iter()
            .rev()
            .map(|(path, title, id)| {
                let title = title.clone().unwrap_or_else(|| {
                    Path::new(path)
                        .file_name()
                        .unwrap()
                        .to_string_lossy()
                        .into_owned()
                });
                (title, sessions.get(id).cloned().unwrap_or_default())
            })
            .collect()
    }
}

impl Workspaces for MemoryWorkspaces {
    fn create<'a>(
        &'a self,
        path: &'a str,
        title: Option<&'a str>,
    ) -> BoxFuture<'a, Result<String, RemoteError>> {
        let result = if !Path::new(path).is_dir() {
            Err(RemoteError::new(
                "workspace/invalid-path",
                format!("cannot create a Workspace at \"{path}\""),
            ))
        } else {
            match self.id_of(path) {
                Some(id) => Ok(id),
                None => {
                    let mut created = self.created.lock().unwrap();
                    let id = format!("ws-{}", created.len() + 1);
                    created.push((path.to_owned(), title.map(str::to_owned), id.clone()));
                    Ok(id)
                }
            }
        };
        async move { result }.boxed()
    }

    fn find<'a>(&'a self, path: &'a str) -> BoxFuture<'a, Result<Option<String>, RemoteError>> {
        let id = self.id_of(path);
        async move { Ok(id) }.boxed()
    }

    fn attach_session<'a>(
        &'a self,
        workspace: &'a str,
        session: &'a str,
    ) -> BoxFuture<'a, Result<(), RemoteError>> {
        let mut sessions = self.sessions.lock().unwrap();
        let list = sessions.entry(workspace.to_owned()).or_default();
        if !list.iter().any(|id| id == session) {
            list.insert(0, session.to_owned());
        }
        async { Ok(()) }.boxed()
    }

    fn archive_session<'a>(&'a self, session: &'a str) -> BoxFuture<'a, Result<(), RemoteError>> {
        let mut archived = self.archived.lock().unwrap();
        if !archived.iter().any(|id| id == session) {
            archived.push(session.to_owned());
        }
        self.pinned.lock().unwrap().retain(|id| id != session);
        async { Ok(()) }.boxed()
    }

    fn pin_session<'a>(&'a self, session: &'a str) -> BoxFuture<'a, Result<(), RemoteError>> {
        let mut pinned = self.pinned.lock().unwrap();
        if !pinned.iter().any(|id| id == session) {
            pinned.insert(0, session.to_owned());
        }
        async { Ok(()) }.boxed()
    }
}

/// providers 插件：路由与存下的 key 记在内存里；`reject` 给出时拒绝下一次新建（什么都不存，同 0.12 测试里设置的 `reject`）。
#[derive(Default)]
pub struct MemoryProviders {
    pub routes: Mutex<IndexMap<String, Profile>>,
    pub keys: Mutex<IndexMap<String, String>>,
    pub reject: Mutex<Option<String>>,
}

impl ProviderRoutes for MemoryProviders {
    fn routes(&self) -> anyhow::Result<Vec<(String, Profile)>> {
        Ok(self
            .routes
            .lock()
            .unwrap()
            .iter()
            .map(|(id, profile)| (id.clone(), profile.clone()))
            .collect())
    }

    fn create<'a>(
        &'a self,
        id: &'a str,
        profile: &'a Profile,
        api_key: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), CreateError>> {
        let result = if self.routes.lock().unwrap().contains_key(id) {
            Err(CreateError::Exists)
        } else if let Some(reason) = self.reject.lock().unwrap().take() {
            Err(CreateError::Rejected(reason))
        } else {
            if let (Some(key), Some(key_ref)) = (api_key, profile.api_key_env.as_deref()) {
                self.keys
                    .lock()
                    .unwrap()
                    .insert(key_ref.to_owned(), key.to_owned());
            }
            self.routes
                .lock()
                .unwrap()
                .insert(id.to_owned(), profile.clone());
            Ok(())
        };
        async move { result }.boxed()
    }
}

/// 插件的开关：`known` 是插件清单里的插件，`disabled` 记下停用的。
#[derive(Default)]
pub struct MemoryPlugins {
    pub known: Vec<String>,
    pub disabled: Mutex<Vec<String>>,
}

impl Plugins for MemoryPlugins {
    fn set_enabled<'a>(
        &'a self,
        name: &'a str,
        enabled: bool,
    ) -> BoxFuture<'a, Result<(), SetEnabledError>> {
        let result = if !self.known.iter().any(|known| known == name) {
            Err(SetEnabledError::UnknownPlugin(name.to_owned()))
        } else {
            assert!(!enabled);
            self.disabled.lock().unwrap().push(name.to_owned());
            Ok(())
        };
        async move { result }.boxed()
    }
}

/// schedule 插件导入时用到的方法（同 0.12 测试的 `MemorySchedule`）：任务连同建它的请求记在内存里，id 按顺序起。规则的换算与
/// 校验由插件自己的单测覆盖；`reject` 给出时建任务报这个输入错误码。
#[derive(Default)]
pub struct MemorySchedule {
    pub tasks: Mutex<Vec<(ScheduledTask, Value)>>,
    pub reject: Mutex<Option<&'static str>>,
}

impl MemorySchedule {
    /// 每个任务的会话、种类、标题、内容与是否进行中。
    pub fn summary(&self) -> Vec<(String, String, String, String, bool)> {
        self.tasks
            .lock()
            .unwrap()
            .iter()
            .map(|(task, _)| {
                (
                    task.session_id.clone(),
                    task.kind.clone(),
                    task.title.clone(),
                    task.prompt.clone(),
                    task.active,
                )
            })
            .collect()
    }
}

impl Schedules for MemorySchedule {
    fn tasks(&self) -> Result<Vec<ScheduledTask>, Failure> {
        Ok(self
            .tasks
            .lock()
            .unwrap()
            .iter()
            .map(|(task, _)| task.clone())
            .collect())
    }

    fn create<'a>(
        &'a self,
        session_id: &'a str,
        request: &'a Value,
    ) -> BoxFuture<'a, Result<String, Failure>> {
        let result = match *self.reject.lock().unwrap() {
            Some(code) => Err(Failure::Input {
                code,
                message: "rejected".into(),
            }),
            None => {
                let mut tasks = self.tasks.lock().unwrap();
                let kind = request
                    .as_object()
                    .unwrap()
                    .keys()
                    .find(|key| *key != "title" && *key != "prompt")
                    .unwrap();
                let task = ScheduledTask {
                    id: format!("schedule-{}", tasks.len() + 1),
                    session_id: session_id.to_owned(),
                    kind: kind.trim_end_matches("_seconds").to_owned(),
                    title: request["title"].as_str().unwrap().to_owned(),
                    prompt: request["prompt"].as_str().unwrap().to_owned(),
                    active: true,
                };
                tasks.push((task.clone(), request.clone()));
                Ok(task.id)
            }
        };
        async move { result }.boxed()
    }

    fn pause<'a>(&'a self, session_id: &'a str, id: &'a str) -> BoxFuture<'a, Result<(), Failure>> {
        for (task, _) in self.tasks.lock().unwrap().iter_mut() {
            if task.id == id && task.session_id == session_id {
                task.active = false;
            }
        }
        async { Ok(()) }.boxed()
    }
}

/// 全部内存实现；会话存储、附件与改动副本用真的，放在自带的临时目录（`home`）里。
pub struct FakeHost {
    pub dir: tempfile::TempDir,
    home: PathBuf,
    pub sessions: Arc<SessionStore>,
    pub attachments: Arc<AttachmentStore>,
    pub changes: Arc<WorkspaceChanges>,
    /// 宿主给没有项目目录的会话用的默认目录。
    pub default_directory: PathBuf,
    /// 通知了几次会话目录变化。
    pub catalog_changes: Arc<AtomicUsize>,
    pub account: Arc<MemoryAccount>,
    pub desktop: Arc<MemoryLegacyDesktop>,
    pub data_sources: Arc<MemoryDataSources>,
    pub config: Arc<ConfigPlugins>,
    pub workspaces: Arc<MemoryWorkspaces>,
    pub providers: Arc<MemoryProviders>,
    pub plugins: Arc<MemoryPlugins>,
    pub schedules: Arc<MemorySchedule>,
}

impl Default for FakeHost {
    fn default() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let (home, default_directory) = (dir.path().join("host"), dir.path().join("default-cwd"));
        std::fs::create_dir_all(&default_directory).unwrap();
        FakeHost::at(dir, home, default_directory)
    }
}

impl FakeHost {
    /// 宿主数据目录在 `home`、默认目录是 `default_directory` 的一份（样本跑批对照用）。
    pub fn at(dir: tempfile::TempDir, home: PathBuf, default_directory: PathBuf) -> Self {
        let changes: ftai_plugin_workspace_changes::Config =
            serde_json::from_value(json!({ "home": home })).unwrap();
        FakeHost {
            sessions: Arc::new(SessionStore::new(&home)),
            attachments: AttachmentStore::new(&home),
            changes: Arc::new(WorkspaceChanges::new(&changes)),
            default_directory,
            catalog_changes: Arc::default(),
            dir,
            home,
            account: Arc::default(),
            desktop: Arc::default(),
            data_sources: Arc::default(),
            config: Arc::default(),
            workspaces: Arc::default(),
            providers: Arc::default(),
            plugins: Arc::default(),
            schedules: Arc::default(),
        }
    }
}

impl FakeHost {
    /// 宿主数据目录（`FTAI_HOST_HOME`）。
    pub fn home(&self) -> PathBuf {
        self.home.clone()
    }

    pub fn targets(&self) -> Targets {
        let data_sources = self.data_sources.clone();
        let plugins = self.plugins.clone();
        Targets {
            account: self.account.clone(),
            desktop: self.desktop.clone(),
            data_sources: Arc::new(move || Some(data_sources.clone() as Arc<dyn DataSources>)),
            memory: self.config.clone(),
            packs: self.config.clone(),
            skills: self.config.clone(),
            mcp: self.config.clone(),
            workspaces: self.workspaces.clone(),
            providers: self.providers.clone(),
            plugins: Arc::new(move || Some(plugins.clone() as Arc<dyn Plugins>)),
            schedules: self.schedules.clone(),
            sessions: self.sessions.clone(),
            attachments: self.attachments.clone(),
            changes: self.changes.clone(),
            default_directory: self.default_directory.clone(),
            catalog_changed: {
                let count = self.catalog_changes.clone();
                Arc::new(move || {
                    count.fetch_add(1, Ordering::SeqCst);
                })
            },
        }
    }
}

/// 旧数据目录：`root/.ftai` 下的文件（字符串原样写，其余写成 JSON），以及 `root/preferences.json`（给了的话）。
pub fn legacy_home(
    root: &Path,
    files: &[(&str, Value)],
    prefs: Option<Value>,
) -> (PathBuf, Option<PathBuf>) {
    let ftai_home = root.join(".ftai");
    std::fs::create_dir_all(&ftai_home).unwrap();
    for (name, value) in files {
        let path = ftai_home.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let text = match value {
            Value::String(text) => text.clone(),
            value => value.to_string(),
        };
        std::fs::write(path, text).unwrap();
    }
    let preferences = prefs.map(|prefs| {
        let path = root.join("preferences.json");
        std::fs::write(&path, prefs.to_string()).unwrap();
        path
    });
    (ftai_home, preferences)
}

/// 一轮的结果：进度、失败项（`<类别> <键>: <错误码>`，整类读不了时键为空）与每一项的记录。
pub struct Round {
    pub status: ImportStatus,
    pub failures: Vec<String>,
    pub results: Vec<(String, String, Option<String>, UnitRecord)>,
}

impl Round {
    /// 每一项的结果，形如 `[键, { status, reason? }]`（失败的带错误码），便于与 0.12 的期望逐项对照。
    pub fn outcomes(&self) -> Vec<Value> {
        self.results
            .iter()
            .map(|(_, key, _, record)| {
                let mut outcome = json!({ "status": record.status });
                if let Some(reason) = &record.reason {
                    outcome["reason"] = reason.clone().into();
                }
                if let Some(error) = &record.error {
                    outcome["error"] = error.code.clone().into();
                }
                json!([key, outcome])
            })
            .collect()
    }

    pub fn done(&self) -> usize {
        self.results
            .iter()
            .filter(|(_, _, _, record)| record.status == UnitStatus::Done)
            .count()
    }
}

/// 按台账跑一轮。
pub async fn run_round(steps: &[ImportStep], ledger: &Arc<Ledger>) -> Round {
    let mut failures = Vec::new();
    let mut results = Vec::new();
    let status = run_import(
        steps,
        ledger,
        RunOptions {
            importer: 2,
            signal: CancellationToken::new(),
            on_progress: &mut |_| {},
            on_failure: &mut |kind, key, failure| {
                failures.push(format!("{kind} {}: {}", key.unwrap_or(""), failure.code));
            },
            on_result: &mut |kind, key, label, record| {
                results.push((
                    kind.to_owned(),
                    key.to_owned(),
                    label.map(str::to_owned),
                    record.clone(),
                ));
            },
            now: &|| 1,
        },
    )
    .await
    .unwrap();
    Round {
        status,
        failures,
        results,
    }
}

/// 用一份新台账跑一轮（同 0.12 测试直接执行每个单元：以前的结果不算）。
pub async fn run_fresh(steps: &[ImportStep]) -> Round {
    let dir = tempfile::tempdir().unwrap();
    let ledger = Arc::new(Ledger::open(dir.path()).unwrap());
    run_round(steps, &ledger).await
}
