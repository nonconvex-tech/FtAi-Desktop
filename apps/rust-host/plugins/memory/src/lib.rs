//! 记忆插件（宿主协议 `ftaiMemory.*`）：支持账号级全局记忆与项目级记忆两层，以及手动审阅整理与后台定期整理。
//!
//! - **两层记忆库**：
//!   - **项目记忆**（`scope: "project"`，默认）：`$FTAI_HOME/memories/<项目 slug>/`，按会话头的项目目录归属（worktree、子 Agent、侧聊共用），与旧版共用目录格式。
//!   - **账号级全局记忆**（`scope: "account"`）：`$FTAI_HOME/account-memories/<slot>/`，已登录账号按 `u-<userId>` 隔离，未登录使用本地默认槽 `local`，切换账号时立即刷新索引避免跨账号泄漏。
//! - **开关与元数据**存在 `FTAI_HOST_HOME/memories.json`（[`state`]）：`enabled`（默认开）、`autoConsolidate`（默认开）与各库整理统计。
//!   开着时挂上系统提示词里的使用规则（`ftai:memory`）、运行环境里的双层索引（`ftai:memory-index`）和两个工具（`memory_read`/`memory_write`），关掉时全部撤下。
//! - **记忆整理**（[`consolidate`]）：
//!   - 手动审阅：`ftaiMemory.previewConsolidation` 生成结构化变更预览，用户确认后经 `ftaiMemory.applyConsolidation` 先核对指纹、备份至 `FTAI_HOST_HOME/memory-backups/` 再批量原子落盘；
//!   - 后台定期整理：默认开启并采用克制门禁（冷却期 + 最低条目/写入次数 + 净删除比例熔断），在写入防抖空闲或会话卸载后串行排队执行。

pub mod consolidate;
pub mod format;
pub mod manage;
pub mod prompt;
pub mod redact;
pub mod slug;
pub mod state;
pub mod store;
pub mod tools;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use ftai_agent::registry::{PromptContext, TOOLS, ToolRegistry};
use ftai_agent::remote::ENGINE;
use ftai_ext::{
    AgentCreated, AgentCreatedPoint, AgentRef, PreAssemble, PreAssemblePoint, PreStep,
    PreStepPoint, PromptSection, SessionDisposed, ToolExecution,
};
use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_llm::routes::LLM;
use ftai_plugin_ftai_account::{FTAI_ACCOUNT, UserChanged};
use ftai_remote::{REMOTE, RemoteError};
use futures::FutureExt;
use serde::Deserialize;
use serde_json::json;
use tokio::sync::Semaphore;

use crate::consolidate::{
    ConsolidationError, ConsolidationModel, ConsolidationPolicy, ValidatedPlan, apply_plan_locked,
    generate_plan, now_unix_ms, read_snapshot, select_model, should_auto_consolidate,
};
use crate::manage::{
    ConsolidationApplyResult, ConsolidationPreview, MemoryAccountInfo, MemoryContent, MemoryEntry,
    MemoryScope, strip_front_matter,
};
use crate::prompt::{MEMORY_POLICY, account_memory_section, project_memory_section};
use crate::slug::{account_memory_root, account_slot, memory_root, scope_state_key};
use crate::state::{
    MemoryStateError, read_memory_state, record_scope_consolidated, record_scope_write,
    write_auto_consolidate, write_memory_enabled,
};
use crate::store::{MemoryStore, ReadMemoryRequest, WriteMemoryRequest, store_stats};
use crate::tools::memory_tools;

const POLICY_SECTION: &str = "ftai:memory";
const INDEX_CONTEXT: &str = "ftai:memory-index";
/// 0.12 的 `system-prompt` 的 SECTION_ORDERS.MCP_SERVERS 之后。
const POLICY_ORDER: i32 = 3100 + 10;
/// 0.12 的 `system-prompt` 的 CONTEXT_ORDERS.SUBAGENT_DELEGATION 之后。
const INDEX_ORDER: i32 = 120 + 10;
const MAX_PENDING_PREVIEWS: usize = 16;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    /// 旧版的数据目录，记忆在其下 `memories` 与 `account-memories`。
    ftai_home: PathBuf,
    /// 开关文件，组合里是 `FTAI_HOST_HOME/memories.json`。
    state_path: PathBuf,
}

#[derive(Default)]
struct Inner {
    /// 上次读到的总开关；从没读成功过时为 None（不开）。
    enabled: Option<bool>,
    /// 后台定期整理开关（默认开）。
    auto_consolidate: bool,
    /// `memories.json` 读不了时的原因。
    state_error: Option<String>,
    /// 当前登录 FtAi 用户 id（未登录为 None，落入 `local` 槽位）。
    account_user_id: Option<String>,
    /// 开着时挂上说明、索引与工具的作用域；关着时为 None。
    mounted: Option<Context>,
    /// 会话的项目记忆目录：建好时按会话头记下，取值时按工作目录补上（会话头没有目录时）。
    roots: HashMap<String, PathBuf>,
    /// 各账号记忆目录上次读到的运行环境段。
    account_sections: HashMap<PathBuf, String>,
    /// 各项目记忆目录上次读到的运行环境段。
    project_sections: HashMap<PathBuf, String>,
}

/// 记忆服务（数据导入经它导旧版 `config.toml` 的记忆开关）。
pub const FTAI_MEMORY: ServiceKey<Memory> = ServiceKey::new("ftaiMemory");

pub struct Memory {
    ctx: Context,
    registry: Arc<ToolRegistry>,
    ftai_home: PathBuf,
    state_path: PathBuf,
    backup_dir: PathBuf,
    store: Arc<MemoryStore>,
    inner: Mutex<Inner>,
    /// 读写开关与整理计数串行：两次写 `memories.json` 不互相覆盖，挂上与撤下不交错。
    switch: tokio::sync::Mutex<()>,
    /// 待审阅的手动整理预览，单次消费。
    pending_previews: Mutex<HashMap<String, ValidatedPlan>>,
    preview_seq: AtomicU64,
    /// 后台自动整理全局并发控制（同一时刻最多跑 1 个）。
    auto_gate: Arc<Semaphore>,
    /// 后台自动整理防抖代次（按目录根路径记）。
    debounce_gen: Mutex<HashMap<PathBuf, u64>>,
    policy: ConsolidationPolicy,
}

/// 管理记忆时读写失败（索引写坏、名字不对、文件不见了）：原因给界面记日志，界面只说操作失败。
fn operation_failed(error: anyhow::Error) -> RemoteError {
    let reason = format!("{error:#}");
    RemoteError::new("ftai-memory/operation-failed", reason.clone())
        .with_details(json!({ "reason": reason }))
}

fn state_unreadable(reason: &str) -> RemoteError {
    RemoteError::new("ftai-memory/state-unreadable", reason)
        .with_details(json!({ "reason": reason }))
}

fn consolidation_error(error: ConsolidationError) -> RemoteError {
    let code = match &error {
        ConsolidationError::NoModel => "ftai-memory/no-model",
        ConsolidationError::PreviewNotFound => "ftai-memory/preview-not-found",
        ConsolidationError::StalePreview => "ftai-memory/stale-preview",
        ConsolidationError::SafetyLimitExceeded(_) | ConsolidationError::Failed(_) => {
            "ftai-memory/consolidation-failed"
        }
    };
    let reason = error.to_string();
    RemoteError::new(code, reason.clone()).with_details(json!({ "reason": reason }))
}

impl Memory {
    /// 现取 Agent 核心的默认工作目录（核心可能在本插件之后激活）。
    fn default_cwd(&self) -> Option<PathBuf> {
        self.ctx
            .get(ENGINE)
            .map(|engine| engine.default_cwd().to_path_buf())
    }

    /// 现取当前登录 FtAi 用户 id：账号插件存在时以它为准，否则沿用 `UserChanged` 记下的值（便于无账号服务的单测）。
    fn current_user_id(&self) -> Option<String> {
        if let Some(account) = self.ctx.get(FTAI_ACCOUNT) {
            return account.current_user_id();
        }
        self.inner.lock().unwrap().account_user_id.clone()
    }

    /// 会话头的项目目录；没有时用当前工作目录。
    fn project_root_for(&self, project: Option<&str>, cwd: &Path) -> PathBuf {
        memory_root(&self.ftai_home, project.map_or(cwd, Path::new))
    }

    /// 当前账号的全局记忆目录（未登录落入 `local`）。
    fn current_account_root(&self) -> PathBuf {
        let user_id = self.current_user_id();
        account_memory_root(&self.ftai_home, user_id.as_deref())
    }

    /// 当前账号槽位信息。
    pub fn account_info(&self) -> MemoryAccountInfo {
        let user_id = self.current_user_id();
        let signed_in = user_id.as_deref().is_some_and(|id| !id.trim().is_empty());
        MemoryAccountInfo {
            slot: account_slot(user_id.as_deref()),
            signed_in,
        }
    }

    /// 切换账号或恢复登录态后更新槽位并刷新账号记忆索引。
    async fn set_account_user(&self, user_id: Option<String>) {
        let changed = {
            let mut inner = self.inner.lock().unwrap();
            if inner.account_user_id == user_id {
                false
            } else {
                inner.account_user_id = user_id;
                inner.account_sections.clear();
                true
            }
        };
        if changed {
            let root = self.current_account_root();
            self.refresh_scope(MemoryScope::Account, root).await;
        }
    }

    /// 读开关并照着挂上或撤下；读不了时沿用上次的，原因记在 `state_error`。调用方持有 `switch`。
    async fn load(self: &Arc<Self>) {
        let path = self.state_path.clone();
        let read = tokio::task::spawn_blocking(move || read_memory_state(&path))
            .await
            .unwrap_or_else(|error| Err(MemoryStateError(error.to_string())));
        let enabled = {
            let mut inner = self.inner.lock().unwrap();
            match read {
                Ok(state) => {
                    inner.enabled = Some(state.enabled);
                    inner.auto_consolidate = state.auto_consolidate;
                    inner.state_error = None;
                }
                Err(MemoryStateError(reason)) => {
                    if inner.state_error.is_none() {
                        tracing::warn!("ftai-memory: {reason}");
                    }
                    inner.state_error = Some(reason);
                }
            }
            inner.enabled == Some(true)
        };
        if enabled {
            if let Err(error) = self.mount() {
                tracing::error!("ftai-memory: mounting failed: {error:#}");
            }
        } else {
            self.unmount();
        }
    }

    fn mount(self: &Arc<Self>) -> anyhow::Result<()> {
        if self.inner.lock().unwrap().mounted.is_some() {
            return Ok(());
        }
        let scope = self.ctx.child("memory: registrations");
        self.registry.section(
            &scope,
            None,
            PromptSection {
                name: POLICY_SECTION.to_owned(),
                order: POLICY_ORDER,
                text: MEMORY_POLICY.to_owned(),
            },
        );
        let memory = Arc::downgrade(self);
        self.registry.optional_context(
            &scope,
            None,
            PromptContext {
                name: INDEX_CONTEXT.to_owned(),
                order: INDEX_ORDER,
                // 只取缓存：读文件在 agent/created、agent/pre-step、账号切换与写入之后
                text: Arc::new(move |input| {
                    memory
                        .upgrade()
                        .map(|memory| memory.cached_context(input.session_id, input.cwd))
                        .unwrap_or_default()
                }),
            },
        )?;
        let memory = Arc::downgrade(self);
        let root_of: tools::RootOf = Arc::new(
            move |exec: &ToolExecution, cwd: &Path, scope: MemoryScope| {
                memory_root_of(&memory, &exec.agent, cwd, scope)
            },
        );
        let memory = Arc::downgrade(self);
        let written: tools::Written = Arc::new(move |scope: MemoryScope, root: PathBuf| {
            let memory = memory.clone();
            async move {
                if let Some(memory) = memory.upgrade() {
                    memory.on_memory_written(scope, root).await;
                }
            }
            .boxed()
        });
        for tool in memory_tools(self.store.clone(), root_of, written) {
            self.registry.register(&scope, None, tool)?;
        }
        self.inner.lock().unwrap().mounted = Some(scope);
        Ok(())
    }

    fn unmount(&self) {
        let mounted = {
            let mut inner = self.inner.lock().unwrap();
            inner.account_sections.clear();
            inner.project_sections.clear();
            inner.mounted.take()
        };
        if let Some(scope) = mounted {
            scope.dispose();
        }
    }

    /// 运行环境段的取值：合并当前账号与本会话项目的记忆索引缓存。
    fn cached_context(&self, session_id: &str, cwd: &Path) -> String {
        let account_root = self.current_account_root();
        let mut inner = self.inner.lock().unwrap();
        let project_root = match inner.roots.get(session_id) {
            Some(root) => root.clone(),
            None => {
                let root = self.project_root_for(None, cwd);
                inner.roots.insert(session_id.to_owned(), root.clone());
                root
            }
        };
        let account = inner
            .account_sections
            .get(&account_root)
            .cloned()
            .unwrap_or_default();
        let project = inner
            .project_sections
            .get(&project_root)
            .cloned()
            .unwrap_or_default();
        match (account.is_empty(), project.is_empty()) {
            (true, true) => String::new(),
            (false, true) => account,
            (true, false) => project,
            (false, false) => format!("{account}\n\n{project}"),
        }
    }

    /// 重读指定作用域下某个记忆目录的索引段；关着时不读（撤下时缓存已清空）。
    async fn refresh_scope(&self, scope: MemoryScope, root: PathBuf) {
        if self.inner.lock().unwrap().mounted.is_none() {
            return;
        }
        let path = root.clone();
        let Ok(text) = tokio::task::spawn_blocking(move || match scope {
            MemoryScope::Account => account_memory_section(&path),
            MemoryScope::Project => project_memory_section(&path),
        })
        .await
        else {
            return;
        };
        let mut inner = self.inner.lock().unwrap();
        if inner.mounted.is_some() {
            match scope {
                MemoryScope::Account => {
                    inner.account_sections.insert(root, text);
                }
                MemoryScope::Project => {
                    inner.project_sections.insert(root, text);
                }
            }
        }
    }

    /// 模型写入记忆成功后的后置动作：刷新索引、递增变动计数、防抖调度后台整理。
    async fn on_memory_written(self: &Arc<Self>, scope: MemoryScope, root: PathBuf) {
        self.refresh_scope(scope, root.clone()).await;
        let scope_key = scope_state_key(&root);
        {
            let _switch = self.switch.lock().await;
            let state_path = self.state_path.clone();
            let key = scope_key.clone();
            let _ =
                tokio::task::spawn_blocking(move || record_scope_write(&state_path, &key)).await;
        }
        self.schedule_auto_consolidation(scope, root);
    }

    /// 会话建好：记下它的项目记忆目录并预热账号与项目两份索引。
    async fn agent_created(&self, agent: AgentRef) {
        let account_root = self.current_account_root();
        self.refresh_scope(MemoryScope::Account, account_root).await;

        let (bind_root, project) = match agent.cwd {
            Some(project) => (true, PathBuf::from(project)),
            None => match self.default_cwd() {
                Some(default_cwd) => (false, default_cwd),
                None => return,
            },
        };
        let root = memory_root(&self.ftai_home, &project);
        if bind_root {
            self.inner
                .lock()
                .unwrap()
                .roots
                .insert(agent.id.clone(), root.clone());
        }
        self.refresh_scope(MemoryScope::Project, root).await;
    }

    /// 组装前与每一步开始：重读开关、账号索引与本会话项目索引。
    async fn pre_step(self: &Arc<Self>, session_id: &str) {
        {
            let _switch = self.switch.lock().await;
            self.load().await;
        }
        let account_root = self.current_account_root();
        self.refresh_scope(MemoryScope::Account, account_root).await;

        let default_cwd = self.default_cwd();
        let root = self
            .inner
            .lock()
            .unwrap()
            .roots
            .get(session_id)
            .cloned()
            .or_else(|| {
                default_cwd
                    .as_ref()
                    .map(|cwd| memory_root(&self.ftai_home, cwd))
            });
        if let Some(root) = root {
            self.refresh_scope(MemoryScope::Project, root).await;
        }
    }

    async fn is_enabled(self: &Arc<Self>) -> Result<bool, RemoteError> {
        let _switch = self.switch.lock().await;
        self.load().await;
        let inner = self.inner.lock().unwrap();
        if let Some(reason) = &inner.state_error {
            return Err(state_unreadable(reason));
        }
        Ok(inner.enabled == Some(true))
    }

    /// 开关记忆（设置页与数据导入）。
    pub async fn set_enabled(self: &Arc<Self>, enabled: bool) -> Result<(), RemoteError> {
        let _switch = self.switch.lock().await;
        let path = self.state_path.clone();
        let written = tokio::task::spawn_blocking(move || write_memory_enabled(&path, enabled))
            .await
            .map_err(RemoteError::internal)?;
        if let Err(error) = written {
            if let Some(MemoryStateError(reason)) = error.downcast_ref::<MemoryStateError>() {
                return Err(state_unreadable(reason));
            }
            let reason = format!("{error:#}");
            return Err(RemoteError::new(
                "ftai-memory/write-failed",
                format!("cannot save the memory switch: {reason}"),
            )
            .with_details(json!({ "reason": reason })));
        }
        self.load().await;
        Ok(())
    }

    async fn is_auto_consolidate_enabled(self: &Arc<Self>) -> Result<bool, RemoteError> {
        let _switch = self.switch.lock().await;
        self.load().await;
        let inner = self.inner.lock().unwrap();
        if let Some(reason) = &inner.state_error {
            return Err(state_unreadable(reason));
        }
        Ok(inner.auto_consolidate)
    }

    async fn set_auto_consolidate_enabled(
        self: &Arc<Self>,
        enabled: bool,
    ) -> Result<(), RemoteError> {
        let _switch = self.switch.lock().await;
        let path = self.state_path.clone();
        let written = tokio::task::spawn_blocking(move || write_auto_consolidate(&path, enabled))
            .await
            .map_err(RemoteError::internal)?;
        if let Err(error) = written {
            if let Some(MemoryStateError(reason)) = error.downcast_ref::<MemoryStateError>() {
                return Err(state_unreadable(reason));
            }
            let reason = format!("{error:#}");
            return Err(RemoteError::new(
                "ftai-memory/write-failed",
                format!("cannot save auto-consolidation setting: {reason}"),
            )
            .with_details(json!({ "reason": reason })));
        }
        self.load().await;
        Ok(())
    }
}

impl Memory {
    /// 解析管理接口的目标根目录。
    fn target_root(
        &self,
        scope: MemoryScope,
        project: Option<&str>,
    ) -> Result<PathBuf, RemoteError> {
        match scope {
            MemoryScope::Account => Ok(self.current_account_root()),
            MemoryScope::Project => {
                let project = project.filter(|p| !p.trim().is_empty()).ok_or_else(|| {
                    RemoteError::new(
                        "ftai-memory/operation-failed",
                        "project path is required when scope is project",
                    )
                })?;
                Ok(memory_root(&self.ftai_home, Path::new(project)))
            }
        }
    }

    async fn list(
        &self,
        scope: MemoryScope,
        project: Option<&str>,
    ) -> Result<Vec<MemoryEntry>, RemoteError> {
        let root = self.target_root(scope, project)?;
        tokio::task::spawn_blocking(move || manage::list(&root))
            .await
            .map_err(RemoteError::internal)?
            .map_err(operation_failed)
    }

    async fn read_memory(
        &self,
        scope: MemoryScope,
        project: Option<&str>,
        name: &str,
    ) -> Result<MemoryContent, RemoteError> {
        let root = self.target_root(scope, project)?;
        let request = ReadMemoryRequest {
            path: format!("{name}.md"),
            line_offset: 1,
            max_lines: None,
        };
        let read = self
            .store
            .read(root, request)
            .await
            .map_err(operation_failed)?;
        Ok(MemoryContent {
            content: strip_front_matter(&read.content).to_owned(),
            truncated: read.truncated,
        })
    }

    /// 删一条或（`name` 为 None 时）全部；删完刷新运行环境里的索引，正在进行的对话下一步看到。
    async fn delete(
        &self,
        scope: MemoryScope,
        project: Option<&str>,
        name: Option<String>,
    ) -> Result<(), RemoteError> {
        let root = self.target_root(scope, project)?;
        let names = match name {
            Some(name) => vec![name],
            None => self
                .list(scope, project)
                .await?
                .into_iter()
                .map(|entry| entry.name)
                .collect(),
        };
        for name in names {
            self.store
                .write(root.clone(), WriteMemoryRequest::Delete { name })
                .await
                .map_err(operation_failed)?;
        }
        self.refresh_scope(scope, root).await;
        Ok(())
    }

    /// 手动整理第 1 步（预览）：使用自定义模型实现（用于测试或真实宿主）。
    pub async fn preview_consolidation_with(
        &self,
        scope: MemoryScope,
        project: Option<&str>,
        model: &dyn ConsolidationModel,
        provider: &str,
        model_id: &str,
        reasoning_effort: Option<String>,
    ) -> Result<ConsolidationPreview, RemoteError> {
        let root = self.target_root(scope, project)?;
        let scope_key = scope_state_key(&root);
        let read_root = root.clone();
        let snapshot = tokio::task::spawn_blocking(move || read_snapshot(&read_root))
            .await
            .map_err(RemoteError::internal)?
            .map_err(operation_failed)?;

        let plan = generate_plan(
            model,
            provider,
            model_id,
            reasoning_effort,
            scope,
            root,
            scope_key,
            &snapshot,
            now_unix_ms(),
            false,
            &self.policy,
        )
        .await
        .map_err(consolidation_error)?;

        let preview_id = format!(
            "preview-{}",
            self.preview_seq.fetch_add(1, Ordering::Relaxed) + 1
        );
        let preview = plan.to_preview(preview_id.clone());
        if plan.has_changes() {
            let mut pending = self.pending_previews.lock().unwrap();
            if pending.len() >= MAX_PENDING_PREVIEWS
                && let Some(oldest) = pending.keys().next().cloned()
            {
                pending.remove(&oldest);
            }
            pending.insert(preview_id, plan);
        }
        Ok(preview)
    }

    /// 手动整理第 1 步（预览）：现取宿主核心与模型路由并调用默认/可用模型。
    async fn preview_consolidation(
        &self,
        scope: MemoryScope,
        project: Option<&str>,
    ) -> Result<ConsolidationPreview, RemoteError> {
        let (Some(engine), Some(routes)) = (self.ctx.get(ENGINE), self.ctx.get(LLM)) else {
            return Err(consolidation_error(ConsolidationError::NoModel));
        };
        let Some((provider, model_id, effort)) = select_model(&routes) else {
            return Err(consolidation_error(ConsolidationError::NoModel));
        };
        tracing::info!(
            "ftai-memory: previewing consolidation (scope={scope:?}, model={provider}/{model_id})"
        );
        let generator = engine.generator();
        self.preview_consolidation_with(scope, project, &generator, &provider, &model_id, effort)
            .await
    }

    /// 手动整理第 2 步（用户审阅确认后应用）：核对指纹 → 备份 → 原子落盘 → 刷新索引。
    pub async fn apply_consolidation(
        &self,
        preview_id: &str,
    ) -> Result<ConsolidationApplyResult, RemoteError> {
        let plan = self
            .pending_previews
            .lock()
            .unwrap()
            .remove(preview_id)
            .ok_or_else(|| consolidation_error(ConsolidationError::PreviewNotFound))?;

        let now_ms = now_unix_ms();
        let scope = plan.scope;
        let root = plan.root.clone();
        let scope_key = plan.scope_key.clone();
        let backup_dir = self.backup_dir.clone();
        let max_backups = self.policy.max_backups;

        let applied = self
            .store
            .with_root_lock(root.clone(), move |locked_root| {
                apply_plan_locked(locked_root, &backup_dir, &plan, now_ms, max_backups, None)
                    .map_err(anyhow::Error::new)
            })
            .await
            .map_err(|error| match error.downcast::<ConsolidationError>() {
                Ok(err) => consolidation_error(err),
                Err(other) => operation_failed(other),
            })?;

        {
            let _switch = self.switch.lock().await;
            let state_path = self.state_path.clone();
            let summary = applied.summary.clone();
            let _ = tokio::task::spawn_blocking(move || {
                record_scope_consolidated(&state_path, &scope_key, now_ms, &summary)
            })
            .await;
        }
        self.refresh_scope(scope, root).await;
        Ok(applied)
    }

    /// 取消未应用的整理预览。
    fn cancel_consolidation(&self, preview_id: &str) {
        self.pending_previews.lock().unwrap().remove(preview_id);
    }

    /// 防抖调度后台自动整理：仅在总开关、自动整理开关与克制门禁全部满足时执行。
    fn schedule_auto_consolidation(self: &Arc<Self>, scope: MemoryScope, root: PathBuf) {
        if self.ctx.get(ENGINE).is_none() || self.ctx.get(LLM).is_none() {
            return;
        }
        let generation = {
            let mut map = self.debounce_gen.lock().unwrap();
            let next = map.get(&root).copied().unwrap_or(0) + 1;
            map.insert(root.clone(), next);
            next
        };
        let memory = Arc::downgrade(self);
        let delay = self.policy.idle_delay;
        self.ctx.spawn(async move {
            tokio::time::sleep(delay).await;
            let Some(memory) = memory.upgrade() else {
                return;
            };
            let current_gen = memory.debounce_gen.lock().unwrap().get(&root).copied();
            if current_gen != Some(generation) {
                return;
            }
            memory.try_auto_consolidate(scope, root).await;
        });
    }

    /// 检查克制门禁并在后台串行执行一次保守整理；任何跳过或失败都只记日志，不打扰用户。
    async fn try_auto_consolidate(self: &Arc<Self>, scope: MemoryScope, root: PathBuf) {
        let (Some(engine), Some(routes)) = (self.ctx.get(ENGINE), self.ctx.get(LLM)) else {
            return;
        };
        let Ok(_permit) = self.auto_gate.clone().try_acquire_owned() else {
            return;
        };
        let scope_key = scope_state_key(&root);
        let now_ms = now_unix_ms();

        // 1. 检查开关与门禁统计
        let state_path = self.state_path.clone();
        let Ok(Ok(state)) =
            tokio::task::spawn_blocking(move || read_memory_state(&state_path)).await
        else {
            return;
        };
        if !state.enabled || !state.auto_consolidate {
            return;
        }
        let scope_stats = state
            .consolidation
            .get(&scope_key)
            .cloned()
            .unwrap_or_default();

        let stats_root = root.clone();
        let Ok(Ok(stats)) = tokio::task::spawn_blocking(move || store_stats(&stats_root)).await
        else {
            return;
        };
        if !should_auto_consolidate(&stats, &scope_stats, now_ms, &self.policy) {
            return;
        }

        // 2. 选模型并生成保守整理计划
        let Some((provider, model_id, effort)) = select_model(&routes) else {
            return;
        };
        let snap_root = root.clone();
        let Ok(Ok(snapshot)) = tokio::task::spawn_blocking(move || read_snapshot(&snap_root)).await
        else {
            return;
        };
        let generator = engine.generator();
        let plan = match generate_plan(
            &generator,
            &provider,
            &model_id,
            effort,
            scope,
            root.clone(),
            scope_key.clone(),
            &snapshot,
            now_ms,
            true,
            &self.policy,
        )
        .await
        {
            Ok(plan) => plan,
            Err(error) => {
                tracing::warn!("ftai-memory: auto-consolidation plan failed: {error}");
                return;
            }
        };

        // 3. 即使没有变更也记录本次检查时间，避免反复触发模型请求
        let backup_dir = self.backup_dir.clone();
        let max_backups = self.policy.max_backups;
        let max_ratio = self.policy.max_auto_delete_ratio;
        let applied = self
            .store
            .with_root_lock(root.clone(), move |locked_root| {
                apply_plan_locked(
                    locked_root,
                    &backup_dir,
                    &plan,
                    now_ms,
                    max_backups,
                    Some(max_ratio),
                )
                .map_err(anyhow::Error::new)
            })
            .await;

        match applied {
            Ok(result) => {
                {
                    let _switch = self.switch.lock().await;
                    let state_path = self.state_path.clone();
                    let summary = result.summary.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        record_scope_consolidated(&state_path, &scope_key, now_ms, &summary)
                    })
                    .await;
                }
                self.refresh_scope(scope, root).await;
                tracing::info!(
                    "ftai-memory: auto-consolidation finished (scope={scope:?}, created={}, updated={}, deleted={})",
                    result.created,
                    result.updated,
                    result.deleted
                );
            }
            Err(error) => {
                tracing::warn!("ftai-memory: auto-consolidation skipped/aborted: {error:#}");
            }
        }
    }
}

/// 工具调用方会话在指定作用域下的记忆目录。
fn memory_root_of(
    memory: &std::sync::Weak<Memory>,
    agent: &AgentRef,
    cwd: &Path,
    scope: MemoryScope,
) -> PathBuf {
    match memory.upgrade() {
        Some(memory) => match scope {
            MemoryScope::Account => memory.current_account_root(),
            MemoryScope::Project => memory.project_root_for(agent.cwd.as_deref(), cwd),
        },
        None => PathBuf::new(),
    }
}

#[derive(Deserialize)]
struct SetEnabledParams {
    enabled: bool,
}

#[derive(Deserialize)]
struct ScopeParams {
    #[serde(default)]
    scope: MemoryScope,
    #[serde(default)]
    project: Option<String>,
}

#[derive(Deserialize)]
struct MemoryParams {
    #[serde(default)]
    scope: MemoryScope,
    #[serde(default)]
    project: Option<String>,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreviewIdParams {
    preview_id: String,
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new("memory", |ctx: Context, config: Config| async move {
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        let remote = ctx
            .get(REMOTE)
            .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
        let engine = ctx.get(ENGINE);
        let account = ctx.get(FTAI_ACCOUNT);
        let initial_user_id = account
            .as_ref()
            .and_then(|account| account.current_user_id());
        let backup_dir = config
            .state_path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join("memory-backups");
        let memory = Arc::new(Memory {
            ctx: ctx.clone(),
            registry,
            ftai_home: config.ftai_home,
            state_path: config.state_path,
            backup_dir,
            store: Arc::new(MemoryStore::default()),
            inner: Mutex::new(Inner {
                auto_consolidate: true,
                account_user_id: initial_user_id,
                ..Inner::default()
            }),
            switch: tokio::sync::Mutex::new(()),
            pending_previews: Mutex::default(),
            preview_seq: AtomicU64::new(0),
            auto_gate: Arc::new(Semaphore::new(1)),
            debounce_gen: Mutex::default(),
            policy: ConsolidationPolicy::default(),
        });
        {
            let _switch = memory.switch.lock().await;
            memory.load().await;
        }
        // 预热当前账号记忆索引
        memory
            .refresh_scope(MemoryScope::Account, memory.current_account_root())
            .await;

        ctx.provide(FTAI_MEMORY, memory.clone())?;

        // 账号恢复与切换监听：确保登录后立即切到 u-<userId>，退出切回 local
        if let Some(account) = account {
            let syncing = Arc::downgrade(&memory);
            let account_wait = account.clone();
            ctx.spawn(async move {
                account_wait.restored().await;
                if let Some(memory) = syncing.upgrade() {
                    memory
                        .set_account_user(account_wait.current_user_id())
                        .await;
                }
            });
        }
        let user_changed = Arc::downgrade(&memory);
        ctx.on::<UserChanged, _, _>(move |user_id: Option<String>| {
            let memory = user_changed.clone();
            async move {
                if let Some(memory) = memory.upgrade() {
                    memory.set_account_user(user_id).await;
                }
            }
        });

        let created = Arc::downgrade(&memory);
        ctx.on::<AgentCreatedPoint, _, _>(move |input: AgentCreated| {
            let memory = created.clone();
            async move {
                if let Some(memory) = memory.upgrade() {
                    memory.agent_created(input.agent).await;
                }
                Ok(())
            }
        });
        // 插件在运行中被重新启用（「功能」开关、依赖撤销后回来）：已在内存里的会话不会再发 agent/created，照它补记目录。
        if let Some(engine) = engine {
            let live = Arc::downgrade(&memory);
            ctx.spawn(async move {
                for session in engine.live_sessions() {
                    let Some(memory) = live.upgrade() else { return };
                    memory.agent_created(session.agent_ref()).await;
                }
            });
        }
        let disposed = Arc::downgrade(&memory);
        ctx.on::<SessionDisposed, _, _>(move |session_id: String| {
            let memory = disposed.clone();
            async move {
                if let Some(memory) = memory.upgrade() {
                    let project_root = memory.inner.lock().unwrap().roots.remove(&session_id);
                    let account_root = memory.current_account_root();
                    if let Some(root) = project_root {
                        memory.schedule_auto_consolidation(MemoryScope::Project, root);
                    }
                    memory.schedule_auto_consolidation(MemoryScope::Account, account_root);
                }
            }
        });
        // 在组装每一步运行环境之前刷新开关与双层索引
        let assembling = Arc::downgrade(&memory);
        ctx.on::<PreAssemblePoint, _, _>(move |input: PreAssemble| {
            let memory = assembling.clone();
            async move {
                if let Some(memory) = memory.upgrade() {
                    memory.pre_step(&input.agent.id).await;
                }
            }
        });
        let stepping = Arc::downgrade(&memory);
        ctx.on_waterfall::<PreStepPoint, _, _>(move |input: PreStep, next| {
            let memory = stepping.clone();
            async move {
                if let Some(memory) = memory.upgrade() {
                    memory.pre_step(&input.agent.id).await;
                }
                next.run(input).await
            }
        });

        let shared = memory.clone();
        remote.call(&ctx, "ftaiMemory.isEnabled", move |(): ()| {
            let memory = shared.clone();
            async move { memory.is_enabled().await }
        })?;
        let shared = memory.clone();
        remote.call(
            &ctx,
            "ftaiMemory.setEnabled",
            move |params: SetEnabledParams| {
                let memory = shared.clone();
                async move { memory.set_enabled(params.enabled).await }
            },
        )?;
        let shared = memory.clone();
        remote.call(
            &ctx,
            "ftaiMemory.isAutoConsolidateEnabled",
            move |(): ()| {
                let memory = shared.clone();
                async move { memory.is_auto_consolidate_enabled().await }
            },
        )?;
        let shared = memory.clone();
        remote.call(
            &ctx,
            "ftaiMemory.setAutoConsolidateEnabled",
            move |params: SetEnabledParams| {
                let memory = shared.clone();
                async move { memory.set_auto_consolidate_enabled(params.enabled).await }
            },
        )?;
        let shared = memory.clone();
        remote.call(&ctx, "ftaiMemory.accountInfo", move |(): ()| {
            let memory = shared.clone();
            async move { Ok(memory.account_info()) }
        })?;
        let shared = memory.clone();
        remote.call(&ctx, "ftaiMemory.list", move |params: ScopeParams| {
            let memory = shared.clone();
            async move { memory.list(params.scope, params.project.as_deref()).await }
        })?;
        let shared = memory.clone();
        remote.call(&ctx, "ftaiMemory.read", move |params: MemoryParams| {
            let memory = shared.clone();
            async move {
                memory
                    .read_memory(params.scope, params.project.as_deref(), &params.name)
                    .await
            }
        })?;
        let shared = memory.clone();
        remote.call(&ctx, "ftaiMemory.delete", move |params: MemoryParams| {
            let memory = shared.clone();
            async move {
                memory
                    .delete(params.scope, params.project.as_deref(), Some(params.name))
                    .await
            }
        })?;
        let shared = memory.clone();
        remote.call(&ctx, "ftaiMemory.clear", move |params: ScopeParams| {
            let memory = shared.clone();
            async move {
                memory
                    .delete(params.scope, params.project.as_deref(), None)
                    .await
            }
        })?;
        let shared = memory.clone();
        remote.call(
            &ctx,
            "ftaiMemory.previewConsolidation",
            move |params: ScopeParams| {
                let memory = shared.clone();
                async move {
                    memory
                        .preview_consolidation(params.scope, params.project.as_deref())
                        .await
                }
            },
        )?;
        let shared = memory.clone();
        remote.call(
            &ctx,
            "ftaiMemory.applyConsolidation",
            move |params: PreviewIdParams| {
                let memory = shared.clone();
                async move { memory.apply_consolidation(&params.preview_id).await }
            },
        )?;
        let shared = memory.clone();
        remote.call(
            &ctx,
            "ftaiMemory.cancelConsolidation",
            move |params: PreviewIdParams| {
                let memory = shared.clone();
                async move {
                    memory.cancel_consolidation(&params.preview_id);
                    Ok(())
                }
            },
        )?;
        // 撤销时清掉状态；注册挂在子作用域上，随插件一起撤销（取值函数与工具只持弱引用）
        let held = memory.clone();
        ctx.effect(move || held.unmount());
        Ok(())
    })
    .inject(&[TOOLS.name(), REMOTE.name()])
}
