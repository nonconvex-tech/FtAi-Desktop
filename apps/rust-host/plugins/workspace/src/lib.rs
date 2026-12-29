//! 工作区登记（服务 `workspaceRegistry` 与宿主协议方法 `workspace.*`），照 0.12 的 `@ftai/plugin-workspace`
//! 与 `api-workspace-controller` 的命令层。
//!
//! - 界面的项目（新建、改名、撤销登记、排序）与会话的归档、置顶、已读经宿主协议方法改登记，参数按名字传，结果与错误码同 0.12。
//! - 界面经 `workspace.watch` 读登记（同 0.12 客户端的 `workspaces.list`）：先推一份快照，之后每次变化推一份，界面据此与
//!   Agent 核心的会话列表合成会话与项目目录。
//! - Agent 核心经 [`ftai_ext::SESSION_WORKSPACES`] 在建会话、分叉时挂接会话，并挡住归档会话的下一步。会话进内存时
//!   （[`ftai_ext::SessionCreated`]）记下它的头，还没落盘的会话也能归档、置顶。
//! - 归档会话后经 [`types::WorkspaceSessionStop`] 请各方停下它的工作（轮次、后台任务、子 agent、终端等）。
//! - TS 插件经服务 `workspaceRegistry` 改同一份登记（[`service`]）。

pub mod dirs;
pub mod registry;
mod service;
pub mod types;

use std::path::PathBuf;
use std::sync::Arc;

use ftai_ext::{SESSION_WORKSPACES, SessionCreated, SessionDeleted, SessionWorkspaces};
use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_remote::{REMOTE, RemoteError};
use futures::StreamExt;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::registry::{WorkspaceRegistry, session_store};
use crate::types::WorkspaceChanged;

/// 工作区登记服务。
pub const WORKSPACE_REGISTRY: ServiceKey<WorkspaceRegistry> = ServiceKey::new("workspaceRegistry");

/// 宿主组合给出的配置。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    /// 宿主数据目录（`FTAI_HOST_HOME`）：登记在 `storages/workspace.json`，会话在 `sessions/`。
    home: PathBuf,
}

#[derive(Deserialize)]
struct PathParams {
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListDirsParams {
    /// 不给时是主目录。
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    show_hidden: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenameParams {
    workspace_id: String,
    title: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceParams {
    workspace_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InsertBeforeParams {
    workspace_id: String,
    #[serde(default)]
    before_workspace_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InsertSessionBeforeParams {
    workspace_id: String,
    session_id: String,
    #[serde(default)]
    before_session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArchiveParams {
    session_id: String,
    /// 先停下会话正在进行的工作再归档（界面的归档都带上）；不带时会话有工作就拒绝。
    #[serde(default)]
    stop_activity: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionParams {
    session_id: String,
}

/// 登记一个方法：`$registry` 在闭包里按同名克隆。
macro_rules! method {
    ($remote:expr, $ctx:expr, $name:literal, $registry:ident, |$params:ident: $ty:ty| $body:expr) => {{
        let shared = $registry.clone();
        $remote.call(&$ctx, $name, move |$params: $ty| {
            let $registry = shared.clone();
            async move { $body }
        })?;
    }};
}

/// 插件：打开登记（读全部会话头，放在阻塞线程上）、提供服务、登记 `workspace.*`。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("workspace", |ctx: Context, config: Config| async move {
        let remote = ctx
            .get(REMOTE)
            .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
        let scope = ctx.clone();
        let registry = Arc::new(
            tokio::task::spawn_blocking(move || {
                WorkspaceRegistry::open(scope, &config.home, session_store(&config.home))
            })
            .await??,
        );
        ctx.provide(WORKSPACE_REGISTRY, registry.clone())?;
        ctx.provide(
            SESSION_WORKSPACES,
            registry.clone() as Arc<dyn SessionWorkspaces>,
        )?;
        service::provide(&ctx, &registry)?;
        let noted = registry.clone();
        ctx.on::<SessionCreated, _, _>(move |header: ftai_session::Header| {
            noted.note_session(&header);
            async {}
        });
        let cleaning = registry.clone();
        ctx.on::<SessionDeleted, _, _>(move |session_ids: Vec<String>| {
            let registry = cleaning.clone();
            async move {
                if let Err(error) = registry.forget_sessions(&session_ids).await {
                    tracing::warn!(
                        sessions = ?session_ids,
                        "workspace: forgetting deleted sessions failed: {}",
                        error.message
                    );
                }
            }
        });

        // 登记的推送：先给一份快照，之后每次 `workspace/changed` 给一份；取快照前到达的几次变化并成一次
        let watchers: Arc<Mutex<Vec<mpsc::UnboundedSender<()>>>> = Arc::default();
        let notified = watchers.clone();
        ctx.on::<WorkspaceChanged, _, _>(move |()| {
            notified.lock().retain(|watcher| watcher.send(()).is_ok());
            async {}
        });
        let shared = registry.clone();
        remote.stream(&ctx, "workspace.watch", move |(): ()| {
            let (sender, changes) = mpsc::unbounded_channel();
            watchers.lock().push(sender);
            let registry = shared.clone();
            let later = futures::stream::unfold(changes, |mut changes| async move {
                changes.recv().await?;
                while changes.try_recv().is_ok() {}
                Some(((), changes))
            });
            futures::stream::once(async {})
                .chain(later)
                .map(move |()| registry.snapshot().map(|snapshot| json!(snapshot)))
        })?;

        method!(
            remote,
            ctx,
            "workspace.create",
            registry,
            |params: PathParams| {
                let (workspace, created) = registry.create(&params.path, None).await?;
                Ok::<Value, RemoteError>(json!({ "workspace": workspace, "created": created }))
            }
        );
        remote.call(
            &ctx,
            "workspace.listDirs",
            |params: ListDirsParams| async move {
                tokio::task::spawn_blocking(move || {
                    dirs::list(
                        params.path.as_deref(),
                        params.show_hidden,
                        dirs::home_dir().as_deref(),
                    )
                })
                .await
                .map_err(RemoteError::internal)?
            },
        )?;
        method!(
            remote,
            ctx,
            "workspace.rename",
            registry,
            |params: RenameParams| {
                let workspace = registry.rename(&params.workspace_id, &params.title).await?;
                Ok::<Value, RemoteError>(json!({ "workspace": workspace }))
            }
        );
        method!(
            remote,
            ctx,
            "workspace.delete",
            registry,
            |params: WorkspaceParams| {
                registry.delete(&params.workspace_id).await?;
                Ok::<Value, RemoteError>(json!({ "deleted": true }))
            }
        );
        method!(
            remote,
            ctx,
            "workspace.insertBefore",
            registry,
            |params: InsertBeforeParams| {
                let workspace_ids = registry
                    .insert_before(&params.workspace_id, params.before_workspace_id.as_deref())
                    .await?;
                Ok::<Value, RemoteError>(json!({ "workspaceIds": workspace_ids }))
            }
        );
        method!(
            remote,
            ctx,
            "workspace.insertSessionBefore",
            registry,
            |params: InsertSessionBeforeParams| {
                let workspace = registry
                    .insert_session_before(
                        &params.workspace_id,
                        &params.session_id,
                        params.before_session_id.as_deref(),
                    )
                    .await?;
                Ok::<Value, RemoteError>(json!({ "workspace": workspace }))
            }
        );
        method!(
            remote,
            ctx,
            "workspace.archiveSession",
            registry,
            |params: ArchiveParams| {
                let archived = registry
                    .archive_session(&params.session_id, params.stop_activity)
                    .await?;
                Ok::<Value, RemoteError>(json!({ "archivedSessionIds": archived }))
            }
        );
        method!(
            remote,
            ctx,
            "workspace.unarchiveSession",
            registry,
            |params: SessionParams| {
                let archived = registry.unarchive_session(&params.session_id).await?;
                Ok::<Value, RemoteError>(json!({ "archivedSessionIds": archived }))
            }
        );
        method!(
            remote,
            ctx,
            "workspace.pinSession",
            registry,
            |params: SessionParams| {
                let pinned = registry.pin_session(&params.session_id).await?;
                Ok::<Value, RemoteError>(json!({ "pinnedSessionIds": pinned }))
            }
        );
        method!(
            remote,
            ctx,
            "workspace.unpinSession",
            registry,
            |params: SessionParams| {
                let pinned = registry.unpin_session(&params.session_id).await?;
                Ok::<Value, RemoteError>(json!({ "pinnedSessionIds": pinned }))
            }
        );
        // 已读状态：桌面端与手机打开会话时标已读，各端的未读因此一致
        method!(
            remote,
            ctx,
            "workspace.markSessionRead",
            registry,
            |params: SessionParams| {
                let read = registry.mark_session_read(&params.session_id).await?;
                Ok::<Value, RemoteError>(json!({ "readState": read }))
            }
        );
        method!(
            remote,
            ctx,
            "workspace.markSessionUnread",
            registry,
            |params: SessionParams| {
                let read = registry.mark_session_unread(&params.session_id).await?;
                Ok::<Value, RemoteError>(json!({ "readState": read }))
            }
        );
        // 对远程控制的控制端放开项目与会话列表。删除只撤销登记，目录与会话日志都不动；列目录只给目录名（见 dirs）
        remote.open_to_controllers(&[
            "workspace.watch",
            "workspace.create",
            "workspace.listDirs",
            "workspace.rename",
            "workspace.delete",
            "workspace.insertBefore",
            "workspace.insertSessionBefore",
            "workspace.archiveSession",
            "workspace.unarchiveSession",
            "workspace.pinSession",
            "workspace.unpinSession",
            "workspace.markSessionRead",
            "workspace.markSessionUnread",
        ])?;
        Ok(())
    })
}
