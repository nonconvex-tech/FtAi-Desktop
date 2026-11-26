//! 会话（同 0.12 导入器的 `import-sessions.ts`）：旧会话按旧界面的规则还原成消息（[`crate::legacy::session_history`]），写成 v4
//! 会话（[`crate::session_log`]），再补上侧栏要的状态。
//!
//! 一个会话的步骤，每一步都可重入（执行器在单元做完才记台账，中途退出会重做整个单元）：
//! 1. 先写它委派出去的子 agent：子 thread 照旧界面打开子 agent 时的读法回放，写成子会话（父会话的入口按子会话 id 打开它），
//!    子会话里再委派的同样处理；
//! 2. 文件存进附件存储（[`crate::session_assets`]），每轮改动的两侧内容存成 workspace-changes 的副本（[`crate::session_changes`]），
//!    都按内容寻址，重跑得到同样的引用；
//! 3. 建日志并在内存里按核心的读法读一遍（[`crate::session_check`]）：写下的会话删不掉也改不了，读不回来的日志一行都不写；
//! 4. 写入：id 由旧 id 确定，同 id 的会话已存在说明上次中途退出过，先比较再续写，见 [`write_log`]；
//! 5. 从磁盘重读一遍，再通知会话目录变了（界面的会话列表随之刷新）；
//! 6. 归入项目的工作区，照旧归档或置顶。这几步本身是幂等的。子会话不归入工作区（侧栏不列子会话，同新版）。
//!
//! 会话的模型、权限、联网搜索与数据源，以及进行中的 goal，写在日志末尾（[`crate::session_settings`]）；子会话的权限按委派时的写法
//! 随父会话。0.12 在第 5 步还写投影缓存（未打开过的会话的侧栏标题），Rust 宿主的会话列表直接从日志读，不用写。
//!
//! 按规则不导入的：新建后还没发出消息的（`pending`）、SSH 远程项目里的。项目已删除的会话照常导入并归档，不归入项目。手机端建的
//! 会话照常导入，来源暂不导入，报告里注明（`remote-control-origin`）。

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use ftai_agent::attachments::AttachmentStore;
use ftai_plugin_workspace_changes::WorkspaceChanges;
use ftai_session::{Event, Header, SessionStore};
use futures::future::BoxFuture;
use indexmap::IndexMap;
use serde_json::{Map, Value, json};
use tokio::sync::OnceCell;

use crate::errors::{ImportError, is_missing_path};
use crate::import_preferences::RouteOf;
use crate::legacy::goals::{GOALS_PATH, LegacyGoal, read_active_goals};
use crate::legacy::js::{self, str_of, trim, truthy};
use crate::legacy::path_uri::{PathConvention, is_absolute_native, resolve_native};
use crate::legacy::session_history::{
    LOCAL_CHANGES_PATH, LegacySessionReader, history_from_thread, session_history,
};
use crate::legacy::session_list::{read_legacy_projects, read_legacy_sessions};
use crate::legacy_files::LegacyFiles;
use crate::runner::{IdMapping, ImportStep, ImportUnit, Recorded, UnitOutcome};
use crate::session_assets::save_session_assets;
use crate::session_changes::{SaveTurnChanges, save_turn_changes};
use crate::session_check::check_session_log;
use crate::session_log::{
    HistoryModel, SessionLog, SessionLogInput, SubagentIdentity, build_session_log,
};
use crate::session_settings::{
    SettingEvent, goal_setting, permission_of, session_settings, subagent_settings,
};
use crate::session_tools::{ChildSession, NATIVE_COMMAND_TOOL};
use crate::targets::Workspaces;
use crate::types::UnitStatus;

/// 会话导入用到的宿主服务。
#[derive(Clone)]
pub struct SessionTarget {
    pub store: Arc<SessionStore>,
    pub workspaces: Arc<dyn Workspaces>,
    pub attachments: Arc<AttachmentStore>,
    /// 每轮改动两侧内容的存储。
    pub changes: Arc<WorkspaceChanges>,
    /// 宿主给没有项目目录的会话用的默认目录（Agent 核心的 `default_cwd`）。
    pub default_directory: PathBuf,
    /// 会话目录变了（Agent 核心的 `catalog_changed`）：界面的会话列表随之刷新。
    pub catalog_changed: Arc<dyn Fn() + Send + Sync>,
}

pub struct SessionStepOptions {
    pub importer: u64,
    /// 旧提供方名称与模型对应的路由：会话的模型选择与历史消息记的提供方都用它。
    pub route_of: RouteOf,
}

/// 导入后的会话 id：由旧 id 确定（重跑算出同一个），带前缀与新版自己建的会话（`session-<uuid>`）区分。
pub fn imported_session_id(old_id: &str) -> String {
    format!("import-{old_id}")
}

/// 会话选中的提供方对应的路由；没选过、没有对应时为 None。提供方这一项失败了时报错，这个会话下次随提供方一起导。
fn session_route(session: &Value, route_of: &RouteOf) -> Result<Option<String>, ImportError> {
    let name = str_of(session, "selectedProviderName")
        .map(trim)
        .unwrap_or("");
    let model = str_of(session, "selectedModel").map(trim).unwrap_or("");
    if name.is_empty() || model.is_empty() {
        return Ok(None);
    }
    route_of(name, model)
}

/// 助手消息记的提供方与模型：会话选中的那个。提供方换成新的路由 id，没有对应的照写原名称，只作历史记录。
fn history_model(session: &Value, route: Option<&str>) -> HistoryModel {
    let named = |key: &str| {
        str_of(session, key)
            .map(trim)
            .filter(|text| !text.is_empty())
            .unwrap_or("unknown")
            .to_owned()
    };
    HistoryModel {
        provider: route.map_or_else(|| named("selectedProviderName"), str::to_owned),
        model: named("selectedModel"),
    }
}

fn same_header(stored: &Header, expected: &Header) -> bool {
    stored.created_at == expected.created_at
        && stored.cwd == expected.cwd
        && stored.is_seeded == expected.is_seeded
        && stored.parent_session == expected.parent_session
        && stored.origin == expected.origin
        && stored.delegation_depth == expected.delegation_depth
}

fn conflict(id: &str, what: &str) -> ImportError {
    ImportError::new(
        "session-conflict",
        format!("session {id} already exists with {what}"),
    )
}

/// 写入会话日志。同 id 的会话已经存在时（上次写到一半退出，或写完了还没记台账）读出来比较：
/// - 已有的是这次的前一段（包括完全相同）：接着写剩下的；
/// - 这次的是已有的前一段：用户已在新版里继续了这个会话，不再写；
/// - 其余（旧数据在两次之间变了，或 id 被别的会话占了）：记为失败，不覆盖。
pub fn write_log(
    store: &SessionStore,
    header: &Header,
    events: &[Event],
) -> Result<(), ImportError> {
    let failed = |error: anyhow::Error| ImportError::unexpected(format!("{error:#}"));
    let Some(stored) = store.read(&header.id).map_err(failed)? else {
        let mut writer = store.create_writer(header.clone()).map_err(failed)?;
        writer.append(events.to_vec()).map_err(failed)?;
        return Ok(());
    };
    if !same_header(&stored.header, header) {
        return Err(conflict(&header.id, "a different header"));
    }
    // 写下的事件经过落盘的格式，比较前把这次的也走一遍
    let expected: Vec<Event> = events
        .iter()
        .map(|event| Event::from_line(&event.to_line()))
        .collect::<anyhow::Result<_>>()
        .map_err(failed)?;
    let common = stored.events.len().min(expected.len());
    if stored.events[..common] != expected[..common] {
        return Err(conflict(&header.id, "different events"));
    }
    if stored.events.len() >= expected.len() {
        return Ok(());
    }
    let (mut writer, _) = store
        .open_writer(&header.id)
        .map_err(failed)?
        .ok_or_else(|| conflict(&header.id, "no log to continue"))?;
    writer
        .append(expected[stored.events.len()..].to_vec())
        .map_err(failed)?;
    Ok(())
}

/// 从磁盘重读：读不回来的会话这一步报错、记为失败。
fn read_back(store: &SessionStore, id: &str) -> Result<(), ImportError> {
    match store.read(id) {
        Ok(Some(loaded)) if !loaded.torn => Ok(()),
        Ok(_) => Err(ImportError::unexpected(format!(
            "session {id} did not read back"
        ))),
        Err(error) => Err(ImportError::unexpected(format!("{error:#}"))),
    }
}

/// 建好的日志落盘：先在内存里按核心的读法读一遍，再写入（[`write_log`]）、从磁盘重读。
pub(crate) async fn store_log(
    store: &Arc<SessionStore>,
    log: &SessionLog,
) -> Result<(), ImportError> {
    check_session_log(&log.header, &log.events).await?;
    let store = store.clone();
    let (header, events) = (log.header.clone(), log.events.clone());
    tokio::task::spawn_blocking(move || {
        write_log(&store, &header, &events)?;
        read_back(&store, &header.id)
    })
    .await
    .map_err(ImportError::unexpected)?
}

/// 项目目录对应的工作区。目录已经不在的为 None（会话不归入项目）；目录还在却没有工作区说明项目这一项没导入成功，这个会话下次
/// 再导。
pub(crate) async fn workspace_of(
    workspaces: &dyn Workspaces,
    folder: &str,
) -> Result<Option<String>, ImportError> {
    if let Err(error) = tokio::fs::metadata(folder).await
        && is_missing_path(&error)
    {
        return Ok(None);
    }
    match workspaces.find(folder).await? {
        Some(workspace) => Ok(Some(workspace)),
        None => Err(ImportError::new(
            "project-not-imported",
            "no workspace for the project directory of this session",
        )),
    }
}

/// 写会话用到的东西：旧数据、宿主服务，以及这个会话（连同它的子会话）的提供方与模型、设置。
struct WriteContext<'a> {
    target: &'a SessionTarget,
    legacy: &'a LegacyFiles,
    reader: &'a LegacySessionReader,
    model: HistoryModel,
    /// 顶层会话的设置事件。
    session_settings: Vec<SettingEvent>,
    /// 子会话的设置事件。
    subagent_settings: Vec<SettingEvent>,
}

/// 要写的一个会话（顶层会话或子 agent 会话）。
struct SessionSpec {
    id: String,
    created_at: u64,
    cwd: String,
    working_directory: Option<String>,
    title: String,
    messages: Vec<Value>,
    /// 来源记录（键序同 0.12）。
    origin: Value,
    /// 子 agent 会话的身份；顶层会话没有。
    subagent: Option<SubagentIdentity>,
}

fn add_counts(into: &mut IndexMap<String, u64>, counts: &IndexMap<String, u64>) {
    for (kind, count) in counts {
        *into.entry(kind.clone()).or_default() += count;
    }
}

/// 旧版子 agent 入口胶囊上的名字：agent 路径的最后一段。
fn agent_label(item: &Value, thread_id: &str) -> String {
    str_of(item, "agentPath")
        .and_then(|path| path.split('/').filter(|part| !part.is_empty()).next_back())
        .unwrap_or(thread_id)
        .to_owned()
}

/// 会话里委派子 agent 的条目（建立子 agent 的那一条；之后的交互与中断不另建）。
fn subagent_starts(messages: &[Value]) -> Vec<(&Value, &str)> {
    let blocks = messages.iter().flat_map(|message| {
        message
            .get("blocks")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
    });
    blocks
        .filter(|block| str_of(block, "type") == Some("tool"))
        .filter_map(|block| block.get("item"))
        .filter(|item| {
            str_of(item, "type") == Some("subAgentActivity")
                && str_of(item, "kind") == Some("started")
        })
        .filter_map(|item| Some((item, str_of(item, "agentThreadId")?)))
        .collect()
}

/// 写一个会话，连同它委派出去的子 agent（先写子会话）。子 thread 读不出、或回放不出消息的，父会话里那一条记为旧内容。fork 出的
/// 会话复制了父会话的历史，里面的子 agent 条目指向同一个子 thread，所以子会话 id 带上父会话的 id，各写一份。`lineage` 是从顶层
/// 会话到这里经过的 thread（子 thread 指回其中之一时不再展开，免得成环）。返回连同子会话在内的旧内容记录条数。
fn write_session_tree<'a>(
    context: &'a WriteContext<'a>,
    spec: SessionSpec,
    lineage: HashSet<String>,
) -> BoxFuture<'a, Result<IndexMap<String, u64>, ImportError>> {
    Box::pin(async move {
        let mut legacy = IndexMap::new();
        let mut children: HashMap<String, ChildSession> = HashMap::new();
        let depth = spec.subagent.as_ref().map_or(0, |subagent| subagent.depth) + 1;
        for (item, thread_id) in subagent_starts(&spec.messages) {
            let key = thread_id.to_lowercase();
            if children.contains_key(&key) || lineage.contains(&key) {
                continue;
            }
            let sources = context.reader.thread_sources(thread_id).await?;
            let thread =
                json!({ "id": thread_id, "createdAt": spec.created_at, "threadId": thread_id });
            let Some(history) = history_from_thread(&thread, &sources, PathConvention::native())
            else {
                continue;
            };
            let first = history
                .messages
                .first()
                .and_then(|message| message.get("createdAt"));
            let created_at = match first.filter(|value| !value.is_null()) {
                None => spec.created_at,
                Some(value) => value
                    .as_f64()
                    .filter(|value| value.fract() == 0.0 && *value >= 0.0)
                    .map(|value| value as u64)
                    .ok_or_else(|| {
                        ImportError::new(
                            "legacy-malformed",
                            "subagent message createdAt is not a timestamp",
                        )
                    })?,
            };
            let prompt = history
                .messages
                .iter()
                .find(|message| str_of(message, "role") == Some("user"))
                .and_then(|message| message.get("content"))
                .filter(|content| !content.is_null())
                .map(|content| js::to_js_string(Some(content)))
                .unwrap_or_default();
            let child = ChildSession {
                id: format!("{}-{key}", spec.id),
                created_at,
                label: agent_label(item, thread_id),
                prompt,
            };
            let mut origin = Map::new();
            origin.insert("importer".into(), spec.origin["importer"].clone());
            origin.insert("sessionId".into(), spec.origin["sessionId"].clone());
            origin.insert("threadId".into(), thread_id.into());
            if let Some(path) = context.reader.rollout_path(thread_id) {
                origin.insert("rolloutPath".into(), path.into());
            }
            origin.insert("source".into(), history.source.into());
            let cwd = history
                .cwd
                .as_ref()
                .and_then(Value::as_str)
                .filter(|cwd| is_absolute_native(cwd))
                .map_or_else(|| spec.cwd.clone(), str::to_owned);
            let mut nested = lineage.clone();
            nested.insert(key.clone());
            let written = write_session_tree(
                context,
                SessionSpec {
                    id: child.id.clone(),
                    created_at,
                    cwd,
                    working_directory: None,
                    title: String::new(),
                    messages: history.messages,
                    origin: Value::Object(origin),
                    subagent: Some(SubagentIdentity {
                        parent: spec.id.clone(),
                        depth,
                        label: child.label.clone(),
                    }),
                },
                nested,
            )
            .await?;
            add_counts(&mut legacy, &written);
            children.insert(key, child);
        }

        let mut assets =
            save_session_assets(&spec.messages, context.legacy, &context.target.attachments)
                .await?;
        assets.changes = save_turn_changes(
            &spec.messages,
            &SaveTurnChanges {
                session_id: &spec.id,
                cwd: spec.working_directory.as_deref().unwrap_or(&spec.cwd),
                local_changes: &context.reader.local_changes,
                store: &context.target.changes,
            },
        )?;
        let child = |item: &Value| {
            str_of(item, "agentThreadId")
                .and_then(|thread| children.get(&thread.to_lowercase()).cloned())
        };
        let log = build_session_log(&SessionLogInput {
            id: &spec.id,
            created_at: spec.created_at,
            cwd: &spec.cwd,
            working_directory: spec.working_directory.as_deref(),
            title: &spec.title,
            messages: &spec.messages,
            model: &context.model,
            origin: spec.origin.clone(),
            assets: &assets,
            child: &child,
            subagent: spec.subagent.as_ref(),
            settings: if spec.subagent.is_none() {
                &context.session_settings
            } else {
                &context.subagent_settings
            },
            command_tool: NATIVE_COMMAND_TOOL,
        });
        store_log(&context.target.store, &log).await?;
        add_counts(&mut legacy, &log.legacy);
        Ok(legacy)
    })
}

/// 导入会话用到的旧数据，各会话共用。
struct SessionContext {
    reader: LegacySessionReader,
    goals: HashMap<String, LegacyGoal>,
    goals_malformed: bool,
}

/// 报告里单列的「每轮改动记录过大」一项。
const LOCAL_CHANGES_KEY: &str = "local-changes";
const LOCAL_CHANGES_TOO_LARGE: &str = "local-changes-too-large";
/// 报告里单列的「goal 库已损坏」一项。
const GOALS_KEY: &str = "goals";
const GOALS_MALFORMED: &str = "goals-malformed";

/// 按规则不导入的原因（见文件头）；只看会话列表与项目，不用读会话内容。
fn skip_reason(session: &Value, projects: &HashMap<String, Value>) -> Option<&'static str> {
    if session.get("pending") == Some(&Value::Bool(true)) {
        return Some("pending");
    }
    let project = project_of(session, projects);
    if session.get("remote").is_some()
        || project.is_some_and(|project| project.get("remote").is_some())
    {
        return Some("remote-project");
    }
    None
}

/// 会话所属的项目（项目 id 为真时）。
fn project_of<'a>(session: &Value, projects: &'a HashMap<String, Value>) -> Option<&'a Value> {
    truthy(session.get("projectId"))
        .then(|| projects.get(&js::to_js_string(session.get("projectId"))))
        .flatten()
}

/// 一个不按规则跳过的会话的导入。
async fn import_session(
    target: &SessionTarget,
    legacy: &LegacyFiles,
    context: &SessionContext,
    projects: &HashMap<String, Value>,
    options: &SessionStepOptions,
    session: &Value,
) -> Result<UnitOutcome, ImportError> {
    let old_id = js::to_js_string(session.get("id"));
    let project = project_of(session, projects);
    let created_at = session
        .get("createdAt")
        .and_then(Value::as_f64)
        .filter(|value| value.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(value))
        .ok_or_else(|| {
            ImportError::new("legacy-malformed", "session createdAt is not a timestamp")
        })? as u64;

    let sources = context.reader.sources(session).await?;
    let history = session_history(session, &sources, PathConvention::native());
    let id = imported_session_id(&old_id);
    // 属于本地项目时头里是项目目录（宿主按它认定归属），实际目录不同（worktree）另记一条切换
    let folder = project.and_then(|project| str_of(project, "folderPath"));
    let actual = [
        history.cwd.as_ref().and_then(Value::as_str),
        str_of(session, "cwd"),
    ]
    .into_iter()
    .flatten()
    .find(|cwd| is_absolute_native(cwd));
    let default_directory = target.default_directory.to_string_lossy();
    let cwd = folder.or(actual).unwrap_or(&default_directory).to_owned();
    let thread_id = str_of(session, "threadId").filter(|thread| !thread.is_empty());
    let rollout_path = thread_id.and_then(|thread| context.reader.rollout_path(thread));
    let route = session_route(session, &options.route_of)?;
    let goal = thread_id.and_then(|thread| context.goals.get(&thread.to_lowercase()));
    let mut settings = session_settings(session, route.as_deref());
    settings.extend(goal.and_then(goal_setting));
    let write_context = WriteContext {
        target,
        legacy,
        reader: &context.reader,
        model: history_model(session, route.as_deref()),
        session_settings: settings,
        subagent_settings: subagent_settings(permission_of(session)),
    };
    // 事件只能是无损 JSON，没有的字段不写
    let mut origin = Map::new();
    origin.insert("importer".into(), options.importer.into());
    origin.insert("sessionId".into(), old_id.clone().into());
    if let Some(thread) = thread_id {
        origin.insert("threadId".into(), thread.into());
    }
    if let Some(path) = rollout_path {
        origin.insert("rolloutPath".into(), path.into());
    }
    origin.insert("source".into(), history.source.into());
    let working_directory = match (folder, actual) {
        (Some(folder), Some(actual)) if resolve_native(actual) != resolve_native(folder) => {
            Some(actual.to_owned())
        }
        _ => None,
    };
    let lineage: HashSet<String> = thread_id.map(str::to_lowercase).into_iter().collect();
    let legacy_counts = write_session_tree(
        &write_context,
        SessionSpec {
            id: id.clone(),
            created_at,
            cwd,
            working_directory,
            title: str_of(session, "title").unwrap_or("").to_owned(),
            messages: history.messages,
            origin: Value::Object(origin),
            subagent: None,
        },
        lineage,
    )
    .await?;
    (target.catalog_changed)();

    if let Some(folder) = folder
        && let Some(workspace) = workspace_of(target.workspaces.as_ref(), folder).await?
    {
        target.workspaces.attach_session(&workspace, &id).await?;
    }
    // 项目已删除的会话：旧版要么在归档页的「已删除的项目」下，要么根本看不到，一律归档
    let orphaned = truthy(session.get("projectId")) && project.is_none();
    if session.get("archived") == Some(&Value::Bool(true)) || orphaned {
        target.workspaces.archive_session(&id).await?;
    } else if session.get("pinned") == Some(&Value::Bool(true)) {
        target.workspaces.pin_session(&id).await?;
    }

    let mut ids = vec![IdMapping {
        kind: "session".into(),
        old_id: old_id.clone(),
        new_id: id.clone(),
    }];
    if let Some(thread) = thread_id {
        ids.push(IdMapping {
            kind: "thread".into(),
            old_id: thread.to_owned(),
            new_id: id,
        });
    }
    Ok(UnitOutcome::Done {
        ids,
        legacy: (!legacy_counts.is_empty()).then_some(legacy_counts),
        notes: if session.get("remoteOrigin") == Some(&Value::Bool(true)) {
            vec!["remote-control-origin".into()]
        } else {
            Vec::new()
        },
    })
}

/// 打开会话要用的旧数据（每轮至多一次）。
async fn open_context(legacy: Arc<LegacyFiles>) -> Result<SessionContext, ImportError> {
    let (reader, goals) = tokio::try_join!(
        LegacySessionReader::open(legacy.clone()),
        read_active_goals(&legacy)
    )?;
    Ok(SessionContext {
        reader,
        goals_malformed: goals.is_none(),
        goals: goals.unwrap_or_default(),
    })
}

/// 只记一项跳过的单元。
fn note(key: &str, label: &str, reason: &'static str) -> ImportUnit {
    ImportUnit::new(
        key,
        move |_| async move { Ok(UnitOutcome::skipped(reason)) },
    )
    .with_label(label)
}

pub fn session_step(
    legacy: Arc<LegacyFiles>,
    target: SessionTarget,
    options: SessionStepOptions,
) -> ImportStep {
    let options = Arc::new(options);
    ImportStep::new("session", move |_signal, recorded: Recorded| {
        let (legacy, target, options) = (legacy.clone(), target.clone(), options.clone());
        async move {
            let (mut sessions, projects) =
                tokio::try_join!(read_legacy_sessions(&legacy), read_legacy_projects(&legacy))?;
            let projects: Arc<HashMap<String, Value>> = Arc::new(
                projects
                    .into_iter()
                    .map(|project| (js::to_js_string(project.get("id")), project))
                    .collect(),
            );
            let opening: Arc<OnceCell<Result<Arc<SessionContext>, ImportError>>> =
                Arc::new(OnceCell::new());
            let open = {
                let (legacy, opening) = (legacy.clone(), opening.clone());
                move || {
                    let (legacy, opening) = (legacy.clone(), opening.clone());
                    async move {
                        opening
                            .get_or_init(|| async { open_context(legacy).await.map(Arc::new) })
                            .await
                            .clone()
                    }
                }
            };
            // 要导的会话都导完了（升级后的多数启动）就不读改动记录、rollout 目录与 goal 库：`local-changes.json` 可能有几百 MB，
            // 每次启动整份读一遍要几秒、内存冲高。还有要导的会话时先读好：goal 库读不了时整类失败、下次再导（会话写下后就不再
            // 补，不能先写成没有 goal 的）；只有库已损坏时不等，会话不带 goal 导入
            let pending = sessions.iter().any(|session| {
                let key = js::to_js_string(session.get("id"));
                recorded
                    .get(&key)
                    .is_none_or(|record| record.status != UnitStatus::Done)
                    && skip_reason(session, &projects).is_none()
            });
            let context = if pending { Some(open().await?) } else { None };
            // 最近用过的先导入，导入期间常用的会话先可用
            let updated = |session: &Value| {
                session
                    .get("updatedAt")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0)
            };
            sessions.sort_by(|a, b| updated(b).total_cmp(&updated(a)));
            let mut units: Vec<ImportUnit> = sessions
                .into_iter()
                .map(|session| {
                    let key = js::to_js_string(session.get("id"));
                    let label = str_of(&session, "title")
                        .map(trim)
                        .filter(|title| !title.is_empty())
                        .map(str::to_owned);
                    let (legacy, target, options, projects, open) = (
                        legacy.clone(),
                        target.clone(),
                        options.clone(),
                        projects.clone(),
                        open.clone(),
                    );
                    let unit = ImportUnit::new(key, move |_signal| async move {
                        if let Some(reason) = skip_reason(&session, &projects) {
                            return Ok(UnitOutcome::skipped(reason));
                        }
                        let context = open().await?;
                        import_session(&target, &legacy, &context, &projects, &options, &session)
                            .await
                    });
                    match label {
                        Some(label) => unit.with_label(label),
                        None => unit,
                    }
                })
                .collect();
            // 每轮改动记录大到读不出时会话照常导入、不带改动卡片（同旧版），在报告里单列一项；这一轮没读时沿用上一轮的结论
            let reason_of = |key: &str| recorded.get(key).and_then(|record| record.reason);
            let too_large = match &context {
                Some(context) => context.reader.local_changes_too_large,
                None => reason_of(LOCAL_CHANGES_KEY).as_deref() == Some(LOCAL_CHANGES_TOO_LARGE),
            };
            if too_large {
                units.push(note(
                    LOCAL_CHANGES_KEY,
                    LOCAL_CHANGES_PATH,
                    LOCAL_CHANGES_TOO_LARGE,
                ));
            }
            // goal 库已损坏时同样单列一项
            let goals_malformed = match &context {
                Some(context) => context.goals_malformed,
                None => reason_of(GOALS_KEY).as_deref() == Some(GOALS_MALFORMED),
            };
            if goals_malformed {
                units.push(note(GOALS_KEY, GOALS_PATH, GOALS_MALFORMED));
            }
            Ok(units)
        }
    })
}
