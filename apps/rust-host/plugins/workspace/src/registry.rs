//! 工作区登记，照 0.12 的 `@ftai/plugin-workspace`（派生自 `workspace`）与 `api-workspace-controller` 的命令层。
//!
//! - 记录与顺序存在存储域 `workspace`（[`crate::types`]），每次修改整份写盘；两步写之间先落可恢复的标记。
//! - 会话归属按会话头的工作目录核对：头里的目录（取真实路径）就是工作区的路径才算归属，否则从投影里滤掉。
//!   会话头按需读：缓存里没有的会话只读它自己的头（0.12 的派生点，避免导入大量历史时每挂一个都全量重读）。
//! - 修改串行执行；每次修改前重读存储文件，并先收尾上一次中断的两步写。

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

use ftai_framework::Context;
use ftai_remote::RemoteError;
use ftai_session::Header;
use ftai_storage::{Domain, DomainSpec, storages_dir};
use serde_json::json;

use crate::types::{
    PendingMutation, ReadState, RegistrySnapshot, SessionActivityRequest, WorkspaceChanged,
    WorkspaceDomainState, WorkspaceRecord, WorkspaceSessionActivity, WorkspaceSessionStop,
    WorkspaceView, iso_from_millis, iso_now, parse_iso_millis,
};

const SPEC: DomainSpec = DomainSpec {
    name: "workspace",
    version: 2,
    tables: &["workspaces"],
};
const TABLE: &str = "workspaces";

/// 会话头的来源：会话存储（[`ftai_session::SessionStore`]），测试里可以换成计数的替身。
pub trait SessionHeaders: Send + Sync {
    /// 全部已存会话的头（历史引导用）。
    fn list(&self) -> Vec<Header>;
    /// 一个会话自己的头；存储里没有时为 None。
    fn find(&self, id: &str) -> Option<Header>;
}

impl SessionHeaders for ftai_session::SessionStore {
    fn list(&self) -> Vec<Header> {
        ftai_session::SessionStore::list(self)
            .into_iter()
            .map(|listed| listed.header)
            .collect()
    }

    fn find(&self, id: &str) -> Option<Header> {
        ftai_session::SessionStore::find(self, id).map(|listed| listed.header)
    }
}

/// 路径是否完整（不依赖进程当前目录或 Windows 的当前盘）。
pub fn fully_qualified(path: &str) -> bool {
    Path::new(path).is_absolute()
}

/// 取真实路径（结尾的分隔符、`..`、符号链接都解析掉），是工作区唯一性的唯一标准；不完整的路径不解析，不存在的路径报错。
pub fn realpath_normalize(path: &str) -> std::io::Result<String> {
    if !fully_qualified(path) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("Workspace path is not fully qualified: '{path}'"),
        ));
    }
    Ok(dunce::canonicalize(path)?.to_string_lossy().into_owned())
}

/// 工作区的默认名：路径的最后一段，没有时（根目录）用整个根。
pub fn default_title(path: &str) -> String {
    Path::new(path).file_name().map_or_else(
        || path.to_owned(),
        |name| name.to_string_lossy().into_owned(),
    )
}

fn error(code: &str, message: impl Into<String>, details: serde_json::Value) -> RemoteError {
    RemoteError::new(code, message).with_details(details)
}

fn internal(error: impl std::fmt::Display) -> RemoteError {
    RemoteError::internal(error)
}

fn not_found(workspace_id: &str) -> RemoteError {
    error(
        "workspace/not-found",
        format!("Workspace \"{workspace_id}\" not found"),
        json!({ "workspaceId": workspace_id }),
    )
}

fn unknown_session(session_id: &str, verb: &str) -> RemoteError {
    error(
        "session/not-found",
        format!(
            "cannot {verb} session '{session_id}': live sessions and session persistence hold no such session"
        ),
        json!({ "sessionId": session_id }),
    )
}

fn request(session_id: &str) -> SessionActivityRequest {
    SessionActivityRequest {
        session_id: session_id.to_owned(),
    }
}

fn attach_invalid(message: String) -> RemoteError {
    error("workspace/attach-invalid", message, json!({}))
}

/// 会话头的索引：读到过的头，以及能用的（真实路径存在且是目录）工作目录；不能用的记下原因供日志。
#[derive(Default)]
struct HeaderIndex {
    headers: HashMap<String, Header>,
    paths: HashMap<String, String>,
    invalid: HashMap<String, String>,
    /// 按需读过、存储里没有的会话：不在每次投影时重读。
    missing: HashSet<String>,
}

impl HeaderIndex {
    fn index(&mut self, header: &Header) {
        let id = header.id.clone();
        self.missing.remove(&id);
        self.paths.remove(&id);
        self.headers.insert(id.clone(), header.clone());
        let Some(cwd) = header.cwd.as_deref() else {
            self.invalid.insert(id, "header has no cwd".into());
            return;
        };
        match realpath_normalize(cwd) {
            Ok(path) if Path::new(&path).is_dir() => {
                self.paths.insert(id.clone(), path);
                self.invalid.remove(&id);
            }
            Ok(_) => {
                self.invalid
                    .insert(id, format!("cwd '{cwd}' is not a directory"));
            }
            Err(_) => {
                self.invalid
                    .insert(id, format!("cwd '{cwd}' does not resolve"));
            }
        }
    }

    fn replace(&mut self, headers: &[Header]) {
        *self = HeaderIndex::default();
        for header in headers {
            self.index(header);
        }
    }
}

pub struct WorkspaceRegistry {
    ctx: Context,
    domain: Domain<WorkspaceDomainState>,
    sessions: Arc<dyn SessionHeaders>,
    index: Mutex<HeaderIndex>,
    /// 修改串行执行：检查与写入之间不会插进别的修改。
    queue: tokio::sync::Mutex<()>,
}

impl WorkspaceRegistry {
    /// 打开存储域、收尾中断的修改、按需做一次历史引导并建会话头索引。存储不一致时报错（插件起不来，不在坏数据上继续写）。
    /// 同步读文件与全部会话头，调用方放在阻塞线程上。
    pub fn open(
        ctx: Context,
        home: &Path,
        sessions: Arc<dyn SessionHeaders>,
    ) -> anyhow::Result<WorkspaceRegistry> {
        let domain = Domain::open(&storages_dir(home), SPEC, WorkspaceDomainState::default())?;
        let registry = WorkspaceRegistry {
            ctx,
            domain,
            sessions,
            index: Mutex::new(HeaderIndex::default()),
            queue: tokio::sync::Mutex::new(()),
        };
        registry.start()?;
        Ok(registry)
    }

    fn start(&self) -> anyhow::Result<()> {
        self.recover_pending_mutation()?;
        let state = self.state()?;
        self.validate(&state)?;
        if !state.initialized {
            let headers = self.sessions.list();
            self.index.lock().unwrap().replace(&headers);
            self.bootstrap(&headers)?;
        } else if !self.records()?.is_empty() {
            let headers = self.sessions.list();
            self.index.lock().unwrap().replace(&headers);
        }
        self.validate(&self.state()?)?;
        // 第一次带着已读状态启动：记下开始记已读的时间，之前结束的轮次都算读过
        let state = self.state()?;
        if state.read_since.is_none() {
            self.domain.set_global(&WorkspaceDomainState {
                read_since: Some(now_millis()),
                ..state
            })?;
        }
        self.report_filtered_candidates();
        Ok(())
    }

    // ── 读取 ────────────────────────────────────────────────────────────────

    fn state(&self) -> anyhow::Result<WorkspaceDomainState> {
        self.domain.global()
    }

    fn records(&self) -> anyhow::Result<Vec<(String, WorkspaceRecord)>> {
        self.domain.records(TABLE)
    }

    fn record(&self, id: &str) -> anyhow::Result<Option<WorkspaceRecord>> {
        self.domain.record(TABLE, id)
    }

    /// 记录里的会话中按会话头核对过归属的；缓存里没有的会话只读它自己的头。
    fn members(&self, record: &WorkspaceRecord) -> Vec<String> {
        self.ensure_indexed(&record.session_ids);
        let index = self.index.lock().unwrap();
        record
            .session_ids
            .iter()
            .filter(|id| index.paths.get(*id) == Some(&record.path))
            .cloned()
            .collect()
    }

    fn ensure_indexed(&self, ids: &[String]) {
        let unknown: Vec<String> = {
            let index = self.index.lock().unwrap();
            ids.iter()
                .filter(|id| !index.headers.contains_key(*id) && !index.missing.contains(*id))
                .cloned()
                .collect()
        };
        for id in unknown {
            let header = self.sessions.find(&id);
            let mut index = self.index.lock().unwrap();
            match header {
                Some(header) => index.index(&header),
                None => {
                    index.missing.insert(id);
                }
            }
        }
    }

    fn view(&self, id: &str, record: &WorkspaceRecord) -> WorkspaceView {
        WorkspaceView {
            workspace_id: id.to_owned(),
            path: record.path.clone(),
            title: record.title.clone(),
            session_ids: self.members(record),
            created_at: record.created_at.clone(),
            updated_at: record.updated_at.clone(),
        }
    }

    /// 按显示顺序的工作区与归档、置顶集。
    pub fn snapshot(&self) -> Result<RegistrySnapshot, RemoteError> {
        let state = self.state().map_err(internal)?;
        let mut workspaces = Vec::new();
        for id in &state.workspace_ids {
            if let Some(record) = self.record(id).map_err(internal)? {
                workspaces.push(self.view(id, &record));
            }
        }
        Ok(RegistrySnapshot {
            workspaces,
            archived_session_ids: state.archived_session_ids,
            pinned_session_ids: state.pinned_session_ids,
            read_since: state.read_since.unwrap_or(0),
            read_states: state.read_states,
        })
    }

    /// 一个工作区；没有时为 None。
    pub fn workspace(&self, id: &str) -> Result<Option<WorkspaceView>, RemoteError> {
        let record = self.record(id).map_err(internal)?;
        Ok(record.map(|record| self.view(id, &record)))
    }

    /// 按真实路径找工作区，不写登记（0.12 的 resolveByPath）：路径不存在或不完整时报错，目录没有登记时为 None。
    pub fn resolve_by_path(&self, path: &str) -> Result<Option<WorkspaceView>, RemoteError> {
        let canonical = realpath_normalize(path).map_err(|failure| {
            error(
                "workspace/invalid-path",
                format!("cannot resolve a Workspace at \"{path}\": {failure}"),
                json!({ "path": path }),
            )
        })?;
        let found = self
            .records()
            .map_err(internal)?
            .into_iter()
            .find(|(_, record)| record.path == canonical);
        Ok(found.map(|(id, record)| self.view(&id, &record)))
    }

    /// 归档集与置顶集。
    pub fn session_sets(&self) -> Result<(Vec<String>, Vec<String>), RemoteError> {
        let state = self.state().map_err(internal)?;
        Ok((state.archived_session_ids, state.pinned_session_ids))
    }

    /// 会话已知（另一个插件刚建的会话还没落盘时，由建它的一方告诉登记它的头，见 [`Self::note_session`]）。
    fn session_known(&self, id: &str) -> bool {
        self.ensure_indexed(&[id.to_owned()]);
        self.index.lock().unwrap().headers.contains_key(id)
    }

    /// 记下一个会话的头：建会话的一方（Agent 核心的会话服务）在会话还没落盘时就要挂接、归档或置顶它。
    pub fn note_session(&self, header: &Header) {
        self.index.lock().unwrap().index(header);
    }

    // ── 修改 ────────────────────────────────────────────────────────────────

    /// 修改的前置：重读存储、收尾中断的两步写。在队列里调用。
    fn prepare(&self) -> Result<(), RemoteError> {
        self.domain.reload().map_err(internal)?;
        self.recover_pending_mutation().map_err(internal)
    }

    fn set_state(&self, state: &WorkspaceDomainState) -> Result<(), RemoteError> {
        self.domain.set_global(state).map_err(internal)
    }

    async fn changed(&self) {
        self.ctx.emit::<WorkspaceChanged>(()).await;
    }

    /// 为一个已存在的目录登记工作区，或取回已登记的同一目录（按真实路径）。新登记的排到最前。`title` 只在新建时用（数据导入带上
    /// 旧项目名，同 0.12 的 `create(path, title)`），不给时取目录名。返回工作区与这次是否新建。
    pub async fn create(
        &self,
        path: &str,
        title: Option<&str>,
    ) -> Result<(WorkspaceView, bool), RemoteError> {
        let invalid = |detail: String| {
            error(
                "workspace/invalid-path",
                format!("cannot create a Workspace at \"{path}\": {detail}"),
                json!({ "path": path }),
            )
        };
        let canonical = realpath_normalize(path).map_err(|error| invalid(error.to_string()))?;
        if !Path::new(&canonical).is_dir() {
            return Err(invalid(format!(
                "cannot create a workspace at '{canonical}': path is not a directory"
            )));
        }
        let _queued = self.queue.lock().await;
        self.prepare()?;
        for (id, record) in self.records().map_err(internal)? {
            if record.path == canonical {
                return Ok((self.view(&id, &record), false));
            }
        }
        let (id, record) = self.create_canonical(&canonical, title)?;
        self.changed().await;
        Ok((self.view(&id, &record), true))
    }

    /// 两步写：先落「新建中」的标记，再写记录，最后写顺序并清掉标记；中途失败按相反顺序撤回。
    fn create_canonical(
        &self,
        canonical: &str,
        title: Option<&str>,
    ) -> Result<(String, WorkspaceRecord), RemoteError> {
        let state = self.state().map_err(internal)?;
        let id = uuid::Uuid::new_v4().to_string();
        let now = iso_now();
        let record = WorkspaceRecord {
            path: canonical.to_owned(),
            title: title.map_or_else(|| default_title(canonical), str::to_owned),
            session_ids: Vec::new(),
            created_at: now.clone(),
            updated_at: now,
        };
        self.set_state(&WorkspaceDomainState {
            pending_mutation: Some(PendingMutation::Create {
                workspace_id: id.clone(),
            }),
            ..state.clone()
        })?;
        if let Err(failure) = self.domain.put(TABLE, &id, &record) {
            let _ = self.set_state(&state);
            return Err(internal(failure));
        }
        let mut workspace_ids = vec![id.clone()];
        workspace_ids.extend(state.workspace_ids.iter().cloned());
        let committed = WorkspaceDomainState {
            pending_mutation: None,
            initialized: true,
            workspace_ids,
            ..state.clone()
        };
        if let Err(failure) = self.set_state(&committed) {
            // 记录撤不掉时标记还在，下次修改或启动时按标记收尾
            if self.domain.delete(TABLE, &id).is_ok() {
                let _ = self.set_state(&state);
            }
            return Err(failure);
        }
        Ok((id, record))
    }

    /// 改名：名字去掉首尾空白后不能为空，也不能与另一个工作区相同（界面要求项目不重名）。
    pub async fn rename(
        &self,
        workspace_id: &str,
        title: &str,
    ) -> Result<WorkspaceView, RemoteError> {
        let title = title.trim();
        if title.is_empty() {
            return Err(error(
                "gateway/bad-request",
                "Workspace rename requires a non-blank title",
                json!({}),
            ));
        }
        let _queued = self.queue.lock().await;
        self.prepare()?;
        let record = self
            .record(workspace_id)
            .map_err(internal)?
            .ok_or_else(|| not_found(workspace_id))?;
        if title != record.title {
            let state = self.state().map_err(internal)?;
            for id in &state.workspace_ids {
                if id != workspace_id
                    && self
                        .record(id)
                        .map_err(internal)?
                        .is_some_and(|other| other.title == title)
                {
                    return Err(error(
                        "workspace/name-conflict",
                        format!("Workspace name '{title}' is already in use"),
                        json!({ "name": title }),
                    ));
                }
            }
            self.mutate_record(workspace_id, |record| {
                Ok(Some(WorkspaceRecord {
                    title: title.to_owned(),
                    ..record.clone()
                }))
            })?;
            self.changed().await;
        }
        let record = self
            .record(workspace_id)
            .map_err(internal)?
            .ok_or_else(|| not_found(workspace_id))?;
        Ok(self.view(workspace_id, &record))
    }

    /// 唯一的记录写入路径：按当前值算出新记录（None 表示不变），滤掉不再通过归属核对的会话，盖上更新时间。
    /// 既没有变化也没有可滤掉的会话时不写盘。
    fn mutate_record(
        &self,
        workspace_id: &str,
        edit: impl FnOnce(&WorkspaceRecord) -> Result<Option<WorkspaceRecord>, RemoteError>,
    ) -> Result<(), RemoteError> {
        let current = self
            .record(workspace_id)
            .map_err(internal)?
            .ok_or_else(|| not_found(workspace_id))?;
        let edited = edit(&current)?;
        let unchanged = edited.is_none();
        let base = edited.unwrap_or_else(|| current.clone());
        let members = self.members(&base);
        if unchanged && members.len() == current.session_ids.len() {
            return Ok(());
        }
        let next = WorkspaceRecord {
            session_ids: members,
            updated_at: iso_now(),
            ..base
        };
        self.domain
            .put(TABLE, workspace_id, &next)
            .map_err(internal)
    }

    /// 撤销一个工作区的登记，目录与会话日志都不动。先改顺序（带「删除中」的标记）再删记录。
    pub async fn delete(&self, workspace_id: &str) -> Result<(), RemoteError> {
        let _queued = self.queue.lock().await;
        self.prepare()?;
        if self.record(workspace_id).map_err(internal)?.is_none() {
            return Err(not_found(workspace_id));
        }
        let state = self.state().map_err(internal)?;
        let next = WorkspaceDomainState {
            pending_mutation: None,
            initialized: true,
            workspace_ids: state
                .workspace_ids
                .iter()
                .filter(|id| *id != workspace_id)
                .cloned()
                .collect(),
            ..state.clone()
        };
        self.set_state(&WorkspaceDomainState {
            pending_mutation: Some(PendingMutation::Delete {
                workspace_id: workspace_id.to_owned(),
            }),
            ..next.clone()
        })?;
        if let Err(failure) = self.domain.delete(TABLE, workspace_id) {
            let _ = self.set_state(&state);
            return Err(internal(failure));
        }
        if let Err(failure) = self.set_state(&next) {
            // 删除已经生效：标记留给启动或下次修改收尾，不把已成立的结果报成失败
            tracing::warn!(
                "workspace '{workspace_id}' was deleted but its pending marker could not be cleared: {}",
                failure.message
            );
        }
        self.changed().await;
        Ok(())
    }

    /// 在显示顺序里移动一个工作区（同 DOM 的 insertBefore）：给了锚点就放到它前面，没给就放到最后。返回整个顺序。
    pub async fn insert_before(
        &self,
        workspace_id: &str,
        before: Option<&str>,
    ) -> Result<Vec<String>, RemoteError> {
        let _queued = self.queue.lock().await;
        self.prepare()?;
        let state = self.state().map_err(internal)?;
        if !state.workspace_ids.iter().any(|id| id == workspace_id) {
            return Err(not_found(workspace_id));
        }
        if let Some(before) = before
            && !state.workspace_ids.iter().any(|id| id == before)
        {
            return Err(not_found(before));
        }
        if before == Some(workspace_id) {
            return Ok(state.workspace_ids);
        }
        let mut workspace_ids: Vec<String> = state
            .workspace_ids
            .iter()
            .filter(|id| *id != workspace_id)
            .cloned()
            .collect();
        let at = before
            .and_then(|before| workspace_ids.iter().position(|id| id == before))
            .unwrap_or(workspace_ids.len());
        workspace_ids.insert(at, workspace_id.to_owned());
        if workspace_ids == state.workspace_ids {
            return Ok(workspace_ids);
        }
        self.set_state(&WorkspaceDomainState {
            workspace_ids: workspace_ids.clone(),
            ..state
        })?;
        self.changed().await;
        Ok(workspace_ids)
    }

    /// 在工作区内移动一个会话的手动顺序。会话或锚点不在归属账里时拒绝。
    pub async fn insert_session_before(
        &self,
        workspace_id: &str,
        session_id: &str,
        before: Option<&str>,
    ) -> Result<WorkspaceView, RemoteError> {
        let _queued = self.queue.lock().await;
        self.prepare()?;
        let move_invalid = |message: String| {
            let mut details = json!({ "workspaceId": workspace_id, "sessionId": session_id });
            if let Some(before) = before {
                details["beforeSessionId"] = json!(before);
            }
            error("workspace/move-invalid", message, details)
        };
        self.mutate_record(workspace_id, |record| {
            if !record.session_ids.iter().any(|id| id == session_id) {
                return Err(move_invalid(format!(
                    "cannot move session '{session_id}' in workspace '{}': the session is not accounted",
                    record.path
                )));
            }
            if let Some(before) = before
                && !record.session_ids.iter().any(|id| id == before)
            {
                return Err(move_invalid(format!(
                    "cannot move session '{session_id}' before '{before}' in workspace '{}': the anchor session is not accounted",
                    record.path
                )));
            }
            if before == Some(session_id) {
                return Ok(None);
            }
            let mut session_ids: Vec<String> =
                record.session_ids.iter().filter(|id| *id != session_id).cloned().collect();
            let at = before
                .and_then(|before| session_ids.iter().position(|id| id == before))
                .unwrap_or(session_ids.len());
            session_ids.insert(at, session_id.to_owned());
            if session_ids == record.session_ids {
                return Ok(None);
            }
            Ok(Some(WorkspaceRecord {
                session_ids,
                ..record.clone()
            }))
        })?;
        self.changed().await;
        let record = self
            .record(workspace_id)
            .map_err(internal)?
            .ok_or_else(|| not_found(workspace_id))?;
        Ok(self.view(workspace_id, &record))
    }

    /// 把会话挂到工作区，排在最前。第一次挂时按会话头核对：头里要有工作目录，取真实路径后就是工作区的路径；
    /// 已经在账上的不再核对（头里的目录与工作区路径都不会变）。给建会话的一方（Agent 核心）与数据导入用。
    pub async fn attach_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<(), RemoteError> {
        let _queued = self.queue.lock().await;
        self.prepare()?;
        let record = self
            .record(workspace_id)
            .map_err(internal)?
            .ok_or_else(|| not_found(workspace_id))?;
        if !record.session_ids.iter().any(|id| id == session_id) {
            let header = self.read_session_header(session_id)?;
            let prefix = format!(
                "cannot attach session '{session_id}' to workspace '{}'",
                record.path
            );
            let Some(cwd) = header.cwd.as_deref() else {
                return Err(attach_invalid(format!(
                    "{prefix}: its stored header carries no cwd to validate against"
                )));
            };
            let canonical = realpath_normalize(cwd).map_err(|_| {
                attach_invalid(format!(
                    "{prefix}: its cwd '{cwd}' does not resolve, so it cannot be validated"
                ))
            })?;
            if !Path::new(&canonical).is_dir() {
                return Err(attach_invalid(format!(
                    "{prefix}: its cwd '{cwd}' is not a directory"
                )));
            }
            if canonical != record.path {
                return Err(attach_invalid(format!(
                    "{prefix}: its cwd resolves to '{canonical}'"
                )));
            }
            let mut index = self.index.lock().unwrap();
            index.paths.insert(session_id.to_owned(), canonical);
            index.invalid.remove(session_id);
        }
        self.mutate_record(workspace_id, |record| {
            if record.session_ids.iter().any(|id| id == session_id) {
                return Ok(None);
            }
            let mut session_ids = vec![session_id.to_owned()];
            session_ids.extend(record.session_ids.iter().cloned());
            Ok(Some(WorkspaceRecord {
                session_ids,
                ..record.clone()
            }))
        })?;
        self.changed().await;
        Ok(())
    }

    fn read_session_header(&self, id: &str) -> Result<Header, RemoteError> {
        self.ensure_indexed(&[id.to_owned()]);
        self.index
            .lock()
            .unwrap()
            .headers
            .get(id)
            .cloned()
            .ok_or_else(|| {
                attach_invalid(format!(
                    "cannot validate session '{id}': session persistence holds no such session"
                ))
            })
    }

    /// 归档一个会话：从所有分组里藏起来，归属位置不动（取消归档时回到原处），同时取消它的置顶。
    /// 不带 `stop_activity` 时会话不能有正在进行的工作；带上时先写归档，再请各方停下它的工作（界面的归档就是这样）。
    /// 已归档的直接返回。返回整个归档集。
    pub async fn archive_session(
        &self,
        session_id: &str,
        stop_activity: bool,
    ) -> Result<Vec<String>, RemoteError> {
        let _queued = self.queue.lock().await;
        self.prepare()?;
        let state = self.state().map_err(internal)?;
        if state.archived_session_ids.iter().any(|id| id == session_id) {
            return Ok(state.archived_session_ids);
        }
        if !self.session_known(session_id) {
            return Err(unknown_session(session_id, "archive"));
        }
        if !stop_activity {
            let activity = self
                .ctx
                .waterfall::<WorkspaceSessionActivity, _, _>(request(session_id), |_| async {
                    Vec::new()
                })
                .await;
            if !activity.is_empty() {
                let kinds: Vec<&str> = activity.iter().map(|entry| entry.kind.as_str()).collect();
                return Err(error(
                    "workspace/session-active",
                    format!(
                        "cannot archive session '{session_id}': the session is active ({})",
                        kinds.join(", ")
                    ),
                    json!({ "sessionId": session_id, "activity": activity }),
                ));
            }
        }
        let state = self.state().map_err(internal)?;
        let mut archived = state.archived_session_ids.clone();
        archived.push(session_id.to_owned());
        self.set_state(&WorkspaceDomainState {
            archived_session_ids: archived.clone(),
            pinned_session_ids: state
                .pinned_session_ids
                .iter()
                .filter(|id| *id != session_id)
                .cloned()
                .collect(),
            ..state
        })?;
        // 归档集先落盘，停下工作时引起的唤醒都已被它挡住。同 0.12：监听者一起跑，失败只记日志，不撤销归档
        if stop_activity {
            for failure in self
                .ctx
                .parallel::<WorkspaceSessionStop, RemoteError>(request(session_id))
                .await
            {
                tracing::warn!(
                    "workspace: stopping session '{session_id}' for archive failed: {failure}"
                );
            }
        }
        self.changed().await;
        Ok(archived)
    }

    /// 取消归档；不在归档集里的直接返回（与别处的操作竞争输了也不算错）。不核对会话是否存在：移除不会引入未知的 id。
    pub async fn unarchive_session(&self, session_id: &str) -> Result<Vec<String>, RemoteError> {
        let _queued = self.queue.lock().await;
        self.prepare()?;
        let state = self.state().map_err(internal)?;
        if !state.archived_session_ids.iter().any(|id| id == session_id) {
            return Ok(state.archived_session_ids);
        }
        let archived: Vec<String> = state
            .archived_session_ids
            .iter()
            .filter(|id| *id != session_id)
            .cloned()
            .collect();
        self.set_state(&WorkspaceDomainState {
            archived_session_ids: archived.clone(),
            ..state
        })?;
        self.changed().await;
        Ok(archived)
    }

    /// 置顶一个会话，排到置顶集的最前。会话要存在且没有归档；已置顶的直接返回。返回整个置顶集。
    pub async fn pin_session(&self, session_id: &str) -> Result<Vec<String>, RemoteError> {
        let _queued = self.queue.lock().await;
        self.prepare()?;
        let state = self.state().map_err(internal)?;
        if state.pinned_session_ids.iter().any(|id| id == session_id) {
            return Ok(state.pinned_session_ids);
        }
        if state.archived_session_ids.iter().any(|id| id == session_id) {
            return Err(error(
                "gateway/bad-request",
                format!("cannot pin session '{session_id}': the session is archived"),
                json!({}),
            ));
        }
        if !self.session_known(session_id) {
            return Err(unknown_session(session_id, "pin"));
        }
        let mut pinned = vec![session_id.to_owned()];
        pinned.extend(state.pinned_session_ids.iter().cloned());
        self.set_state(&WorkspaceDomainState {
            pinned_session_ids: pinned.clone(),
            ..state
        })?;
        self.changed().await;
        Ok(pinned)
    }

    /// 取消置顶；不在置顶集里的直接返回。
    pub async fn unpin_session(&self, session_id: &str) -> Result<Vec<String>, RemoteError> {
        let _queued = self.queue.lock().await;
        self.prepare()?;
        let state = self.state().map_err(internal)?;
        if !state.pinned_session_ids.iter().any(|id| id == session_id) {
            return Ok(state.pinned_session_ids);
        }
        let pinned: Vec<String> = state
            .pinned_session_ids
            .iter()
            .filter(|id| *id != session_id)
            .cloned()
            .collect();
        self.set_state(&WorkspaceDomainState {
            pinned_session_ids: pinned.clone(),
            ..state
        })?;
        self.changed().await;
        Ok(pinned)
    }

    /// 把会话标为已读：已读时间记成现在，清掉手动标的未读。会话要已知（同置顶）。返回它的已读状态。
    pub async fn mark_session_read(&self, session_id: &str) -> Result<ReadState, RemoteError> {
        self.set_read_state(session_id, "mark read", |current| ReadState {
            read_at: now_millis().max(current.map_or(0, |state| state.read_at)),
            marked_unread: false,
        })
        .await
    }

    /// 把会话标为未读：已读时间不动，下次读时清掉。会话要已知。返回它的已读状态。
    pub async fn mark_session_unread(&self, session_id: &str) -> Result<ReadState, RemoteError> {
        self.set_read_state(session_id, "mark unread", |current| ReadState {
            read_at: current.map_or(0, |state| state.read_at),
            marked_unread: true,
        })
        .await
    }

    /// 会话被永久删除后，清掉工作区归属账、归档集、置顶集、已读状态与内存索引中的残余记录。
    pub async fn forget_sessions(&self, session_ids: &[String]) -> Result<(), RemoteError> {
        if session_ids.is_empty() {
            return Ok(());
        }
        let _queued = self.queue.lock().await;
        self.prepare()?;
        let doomed: HashSet<&str> = session_ids.iter().map(String::as_str).collect();
        let mut changed = false;

        let records = self.records().map_err(internal)?;
        for (id, record) in records {
            if record
                .session_ids
                .iter()
                .any(|sid| doomed.contains(sid.as_str()))
            {
                let next_ids: Vec<String> = record
                    .session_ids
                    .into_iter()
                    .filter(|sid| !doomed.contains(sid.as_str()))
                    .collect();
                self.domain
                    .put(
                        TABLE,
                        &id,
                        &WorkspaceRecord {
                            session_ids: next_ids,
                            updated_at: iso_now(),
                            ..record
                        },
                    )
                    .map_err(internal)?;
                changed = true;
            }
        }

        let state = self.state().map_err(internal)?;
        let archived: Vec<String> = state
            .archived_session_ids
            .iter()
            .filter(|sid| !doomed.contains(sid.as_str()))
            .cloned()
            .collect();
        let pinned: Vec<String> = state
            .pinned_session_ids
            .iter()
            .filter(|sid| !doomed.contains(sid.as_str()))
            .cloned()
            .collect();
        let mut read_states = state.read_states.clone();
        let read_removed = session_ids
            .iter()
            .fold(false, |acc, sid| read_states.remove(sid).is_some() || acc);
        if archived.len() != state.archived_session_ids.len()
            || pinned.len() != state.pinned_session_ids.len()
            || read_removed
        {
            self.set_state(&WorkspaceDomainState {
                archived_session_ids: archived,
                pinned_session_ids: pinned,
                read_states,
                ..state
            })?;
            changed = true;
        }

        {
            let mut index = self.index.lock().unwrap();
            for sid in session_ids {
                index.headers.remove(sid);
                index.paths.remove(sid);
                index.invalid.remove(sid);
            }
        }

        if changed {
            self.changed().await;
        }
        Ok(())
    }

    /// 改一个会话的已读状态；没变时不写盘、不推送。没有记录的会话按 `read_since` 读过，所以第一次标未读时已读时间取它。
    async fn set_read_state(
        &self,
        session_id: &str,
        action: &str,
        next: impl FnOnce(Option<&ReadState>) -> ReadState,
    ) -> Result<ReadState, RemoteError> {
        let _queued = self.queue.lock().await;
        self.prepare()?;
        if !self.session_known(session_id) {
            return Err(unknown_session(session_id, action));
        }
        let mut state = self.state().map_err(internal)?;
        let baseline = state.read_since.map(|since| ReadState {
            read_at: since,
            marked_unread: false,
        });
        let current = state.read_states.get(session_id).or(baseline.as_ref());
        let updated = next(current);
        if current == Some(&updated) {
            return Ok(updated);
        }
        state
            .read_states
            .insert(session_id.to_owned(), updated.clone());
        self.set_state(&state)?;
        self.changed().await;
        Ok(updated)
    }

    // ── 启动 ────────────────────────────────────────────────────────────────

    /// 收尾持久状态里点名的那一个中断的修改。顺序与记录的其他分歧仍交给校验报错，不按形状猜是哪个操作留下的。
    fn recover_pending_mutation(&self) -> anyhow::Result<()> {
        let state = self.state()?;
        let Some(pending) = state.pending_mutation.clone() else {
            return Ok(());
        };
        let workspace_id = pending.workspace_id();
        anyhow::ensure!(
            !state.workspace_ids.iter().any(|id| id == workspace_id),
            "workspace domain is inconsistent: pending {pending} workspace '{workspace_id}' is still present in registry order"
        );
        if self.record(workspace_id)?.is_some() {
            self.domain.delete(TABLE, workspace_id)?;
        }
        self.domain.set_global(&WorkspaceDomainState {
            pending_mutation: None,
            ..state
        })
    }

    fn validate(&self, state: &WorkspaceDomainState) -> anyhow::Result<()> {
        let records = self.records()?;
        let keys: HashSet<&str> = records.iter().map(|(id, _)| id.as_str()).collect();
        let mut order = HashSet::new();
        for id in &state.workspace_ids {
            anyhow::ensure!(
                order.insert(id.as_str()),
                "workspace domain is inconsistent: registry order repeats workspace '{id}'"
            );
            anyhow::ensure!(
                keys.contains(id.as_str()),
                "workspace domain is inconsistent: registry order references missing workspace '{id}'"
            );
        }
        if state.initialized && order.len() != keys.len() {
            let orphan = keys
                .iter()
                .find(|id| !order.contains(*id))
                .copied()
                .unwrap_or_default();
            anyhow::bail!(
                "workspace domain is inconsistent: workspace '{orphan}' is absent from registry order"
            );
        }
        let mut paths: HashMap<&str, &str> = HashMap::new();
        let mut accounted: HashMap<&str, &str> = HashMap::new();
        for (id, record) in &records {
            if let Some(holder) = paths.insert(record.path.as_str(), id.as_str()) {
                anyhow::bail!(
                    "workspace domain is inconsistent: path '{}' is claimed by both workspace '{holder}' and workspace '{id}'",
                    record.path
                );
            }
            for session_id in &record.session_ids {
                if let Some(holder) = accounted.insert(session_id.as_str(), id.as_str()) {
                    anyhow::bail!(
                        "workspace domain is inconsistent: session '{session_id}' is accounted by both workspace '{holder}' and workspace '{id}'"
                    );
                }
            }
        }
        Ok(())
    }

    /// 一次性的历史引导：按会话头的工作目录把已有会话分组，每组建一个工作区（已有同路径的工作区就补进它的账），
    /// 按各组最新会话的时间排好顺序，最后把登记标为已引导。
    fn bootstrap(&self, headers: &[Header]) -> anyhow::Result<()> {
        let state = self.state()?;
        let paths = self.index.lock().unwrap().paths.clone();
        let mut groups_by_path: HashMap<String, Vec<&Header>> = HashMap::new();
        for header in headers {
            if let Some(path) = paths.get(&header.id) {
                groups_by_path.entry(path.clone()).or_default().push(header);
            }
        }
        let mut groups: Vec<(String, Vec<&Header>, i64)> = groups_by_path
            .into_iter()
            .map(|(path, mut group)| {
                // 新的在前，同一时间按 id
                group.sort_by(|left, right| {
                    right
                        .created_at
                        .cmp(&left.created_at)
                        .then(left.id.cmp(&right.id))
                });
                let newest = group[0].created_at as i64;
                (path, group, newest)
            })
            .collect();
        groups.sort_by(|left, right| right.2.cmp(&left.2).then(left.0.cmp(&right.0)));

        let mut by_path: HashMap<String, String> = HashMap::new();
        let mut accounted: HashMap<String, String> = HashMap::new();
        for (id, record) in self.records()? {
            by_path.insert(record.path.clone(), id.clone());
            for session_id in record.session_ids {
                accounted.insert(session_id, id.clone());
            }
        }

        for (path, group, newest) in &groups {
            let Some(id) = by_path.get(path).cloned() else {
                let session_ids: Vec<String> = group
                    .iter()
                    .map(|header| header.id.clone())
                    .filter(|session_id| !accounted.contains_key(session_id))
                    .collect();
                if session_ids.is_empty() {
                    continue;
                }
                let id = uuid::Uuid::new_v4().to_string();
                let created_at = iso_from_millis(*newest);
                self.domain.put(
                    TABLE,
                    &id,
                    &WorkspaceRecord {
                        path: path.clone(),
                        title: default_title(path),
                        session_ids: session_ids.clone(),
                        created_at: created_at.clone(),
                        updated_at: created_at,
                    },
                )?;
                by_path.insert(path.clone(), id.clone());
                for session_id in session_ids {
                    accounted.insert(session_id, id.clone());
                }
                continue;
            };
            let current: WorkspaceRecord = self
                .record(&id)?
                .ok_or_else(|| anyhow::anyhow!("workspace '{id}' disappeared during bootstrap"))?;
            let historical: Vec<String> = group
                .iter()
                .map(|header| header.id.clone())
                .filter(|session_id| accounted.get(session_id).is_none_or(|holder| *holder == id))
                .collect();
            let historical_set: HashSet<&String> = historical.iter().collect();
            let mut session_ids = historical.clone();
            session_ids.extend(
                current
                    .session_ids
                    .iter()
                    .filter(|session_id| !historical_set.contains(session_id))
                    .cloned(),
            );
            if session_ids == current.session_ids {
                continue;
            }
            self.domain.put(
                TABLE,
                &id,
                &WorkspaceRecord {
                    session_ids,
                    updated_at: iso_now(),
                    ..current
                },
            )?;
            for session_id in historical {
                accounted.insert(session_id, id.clone());
            }
        }

        let group_rank: HashMap<&str, i64> = groups
            .iter()
            .map(|(path, _, newest)| (path.as_str(), *newest))
            .collect();
        let prior_rank: HashMap<&str, usize> = state
            .workspace_ids
            .iter()
            .enumerate()
            .map(|(index, id)| (id.as_str(), index))
            .collect();
        let mut entries = self.records()?;
        let time = |record: &WorkspaceRecord| {
            group_rank
                .get(record.path.as_str())
                .copied()
                .unwrap_or_else(|| parse_iso_millis(&record.created_at).unwrap_or(0))
        };
        entries.sort_by(|(left_id, left), (right_id, right)| {
            time(right)
                .cmp(&time(left))
                .then_with(|| {
                    let rank = |id: &str| prior_rank.get(id).copied().unwrap_or(usize::MAX);
                    rank(left_id).cmp(&rank(right_id))
                })
                .then_with(|| left_id.cmp(right_id))
        });
        let workspace_ids: Vec<String> = entries.into_iter().map(|(id, _)| id).collect();
        let fresh = |initialized| WorkspaceDomainState {
            initialized,
            workspace_ids: workspace_ids.clone(),
            archived_session_ids: state.archived_session_ids.clone(),
            pinned_session_ids: state.pinned_session_ids.clone(),
            read_since: state.read_since,
            read_states: state.read_states.clone(),
            ..WorkspaceDomainState::default()
        };
        if state.workspace_ids != workspace_ids {
            self.domain.set_global(&fresh(false))?;
        }
        self.domain.set_global(&fresh(true))
    }

    /// 启动时记下被滤出归属的会话及原因（只记日志）。
    fn report_filtered_candidates(&self) {
        let Ok(records) = self.records() else {
            return;
        };
        let index = self.index.lock().unwrap();
        for (id, record) in records {
            for session_id in &record.session_ids {
                let path = index.paths.get(session_id);
                if path == Some(&record.path) {
                    continue;
                }
                let reason = index.invalid.get(session_id).cloned().unwrap_or_else(|| {
                    if index.headers.contains_key(session_id) {
                        format!(
                            "canonical cwd '{}' differs from workspace path '{}'",
                            path.map_or("", String::as_str),
                            record.path
                        )
                    } else {
                        "session header is missing".to_owned()
                    }
                });
                tracing::warn!(
                    "workspace '{id}' filtered session '{session_id}' from membership: {reason}"
                );
            }
        }
    }
}

/// 给 Agent 核心的接口（[`ftai_ext::SessionWorkspaces`]）：建会话与分叉时挂接，归档的会话不再请求模型。读登记失败时记日志、
/// 按没有处理：挂接报错，门禁放行（归档门禁不是安全边界，同 0.12 读不到登记时的结果）。
impl ftai_ext::SessionWorkspaces for WorkspaceRegistry {
    fn workspace_path(&self, workspace_id: &str) -> Option<String> {
        let snapshot = self.snapshot().inspect_err(log_lookup).ok()?;
        snapshot
            .workspaces
            .into_iter()
            .find(|workspace| workspace.workspace_id == workspace_id)
            .map(|workspace| workspace.path)
    }

    fn workspace_of(&self, session_id: &str) -> Option<String> {
        let snapshot = self.snapshot().inspect_err(log_lookup).ok()?;
        snapshot
            .workspaces
            .into_iter()
            .find(|workspace| workspace.session_ids.iter().any(|id| id == session_id))
            .map(|workspace| workspace.workspace_id)
    }

    /// 每一步开始前都会问：只读归档集，不算整份快照（快照逐个核对归属，过滤掉的会话会记日志）。
    fn is_archived(&self, session_id: &str) -> bool {
        self.read_archived(|ids| ids.iter().any(|id| id == session_id))
    }

    /// 同 [`Self::is_archived`] 只读归档集：归档的会话不论归属都在里面（0.12 的归档集与工作区的账目分开）。
    fn archived_session_ids(&self) -> Vec<String> {
        self.read_archived(<[String]>::to_vec)
    }

    fn attach_session<'a>(
        &'a self,
        workspace_id: &'a str,
        header: &'a Header,
    ) -> futures::future::BoxFuture<'a, Result<(), RemoteError>> {
        Box::pin(async move {
            self.note_session(header);
            WorkspaceRegistry::attach_session(self, workspace_id, &header.id).await
        })
    }
}

impl WorkspaceRegistry {
    /// 读归档集；读不到时记日志，按空集处理。
    fn read_archived<T: Default>(&self, read: impl FnOnce(&[String]) -> T) -> T {
        self.state()
            .map(|state| read(&state.archived_session_ids))
            .unwrap_or_else(|error| {
                tracing::warn!("workspace registry could not be read: {error:#}");
                T::default()
            })
    }
}

fn log_lookup(error: &RemoteError) {
    tracing::warn!("workspace registry lookup failed: {}", error.message);
}

/// 数据目录下的会话存储（`FTAI_HOST_HOME/sessions`）。
pub fn session_store(home: &Path) -> Arc<dyn SessionHeaders> {
    Arc::new(ftai_session::SessionStore::new(home))
}

/// 现在的时间（毫秒）：已读时间与会话事件的时间同一个钟。
fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64)
}
