//! 给 TS 插件的工作区登记（服务 `workspaceRegistry`，0.12 的 `ctx.workspaceRegistry`）：与界面同一份登记、同一条路径。这里只是
//! 翻译：工作区的字段名同 0.12（`id`，界面是 `workspaceId`），错误码翻成 SDK 能分出 0.12 错误类的几个。

use std::sync::Arc;

use ftai_ext::{
    ApiError, Caller, SessionActivity, WORKSPACE_REGISTRY_API, Workspace, WorkspaceRegistryApi,
};
use ftai_framework::Context;
use ftai_remote::RemoteError;
use futures::FutureExt;
use futures::future::BoxFuture;

use crate::registry::WorkspaceRegistry;
use crate::types::WorkspaceView;

struct Service(Arc<WorkspaceRegistry>);

pub(crate) fn provide(ctx: &Context, registry: &Arc<WorkspaceRegistry>) -> anyhow::Result<()> {
    ctx.provide(
        WORKSPACE_REGISTRY_API,
        Arc::new(Service(registry.clone())) as Arc<dyn WorkspaceRegistryApi>,
    )?;
    Ok(())
}

fn workspace(view: WorkspaceView) -> Workspace {
    Workspace {
        id: view.workspace_id,
        path: view.path,
        title: view.title,
        session_ids: view.session_ids,
        created_at: view.created_at,
        updated_at: view.updated_at,
    }
}

/// 插件要分辨的错误保留错误码（`ApiError` 的错误码是静态的），其余只留说明。
fn api_error(error: RemoteError) -> anyhow::Error {
    let code = match error.code.as_str() {
        "workspace/invalid-path" => "workspace/invalid-path",
        "session/not-found" => "session/not-found",
        _ => return anyhow::anyhow!(error.message),
    };
    ApiError::new(code, error.message).into()
}

/// 排序时没有的那个 id：说明就是它，SDK 据此建 `WorkspaceOrderInvalidError`。
fn order_error(error: RemoteError) -> anyhow::Error {
    if error.code != "workspace/not-found" {
        return api_error(error);
    }
    let missing = error
        .details
        .as_ref()
        .and_then(|details| details["workspaceId"].as_str());
    ApiError::new("workspace/order-invalid", missing.unwrap_or_default()).into()
}

impl Service {
    fn with<T, F, Fut>(&self, run: F) -> BoxFuture<'static, anyhow::Result<T>>
    where
        F: FnOnce(Arc<WorkspaceRegistry>) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<T>> + Send + 'static,
        T: Send + 'static,
    {
        let registry = self.0.clone();
        async move { run(registry).await }.boxed()
    }
}

impl WorkspaceRegistryApi for Service {
    fn create(
        &self,
        _caller: &Caller,
        path: String,
        title: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<Workspace>> {
        self.with(move |registry| async move {
            let (view, _created) = registry
                .create(&path, title.as_deref())
                .await
                .map_err(api_error)?;
            Ok(workspace(view))
        })
    }

    fn get(
        &self,
        _caller: &Caller,
        id: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<Workspace>>> {
        self.with(move |registry| async move {
            Ok(registry.workspace(&id).map_err(api_error)?.map(workspace))
        })
    }

    fn list(&self, _caller: &Caller) -> BoxFuture<'static, anyhow::Result<Vec<Workspace>>> {
        self.with(|registry| async move {
            let snapshot = registry.snapshot().map_err(api_error)?;
            Ok(snapshot.workspaces.into_iter().map(workspace).collect())
        })
    }

    /// 同 0.12：不认识的 id 不算失败。
    fn delete(&self, _caller: &Caller, id: String) -> BoxFuture<'static, anyhow::Result<bool>> {
        self.with(move |registry| async move {
            match registry.delete(&id).await {
                Ok(()) => Ok(true),
                Err(error) if error.code == "workspace/not-found" => Ok(false),
                Err(error) => Err(api_error(error)),
            }
        })
    }

    fn insert_before(
        &self,
        _caller: &Caller,
        id: String,
        before: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<Vec<String>>> {
        self.with(move |registry| async move {
            registry
                .insert_before(&id, before.as_deref())
                .await
                .map_err(order_error)
        })
    }

    /// 有工作时登记不动，交回这些工作：SDK 据此建 `WorkspaceActiveSessionError`（宿主协议的错误带不了结构）。
    fn archive_session(
        &self,
        _caller: &Caller,
        session_id: String,
        stop_activity: bool,
    ) -> BoxFuture<'static, anyhow::Result<Vec<SessionActivity>>> {
        self.with(move |registry| async move {
            match registry.archive_session(&session_id, stop_activity).await {
                Ok(_) => Ok(Vec::new()),
                Err(error) if error.code == "workspace/session-active" => {
                    let activity = error
                        .details
                        .as_ref()
                        .map(|details| details["activity"].clone())
                        .unwrap_or_default();
                    Ok(serde_json::from_value(activity)?)
                }
                Err(error) => Err(api_error(error)),
            }
        })
    }

    fn unarchive_session(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        self.with(move |registry| async move {
            registry
                .unarchive_session(&session_id)
                .await
                .map(drop)
                .map_err(api_error)
        })
    }

    fn pin_session(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        self.with(move |registry| async move {
            match registry.pin_session(&session_id).await {
                Ok(_) => Ok(()),
                // 登记里置顶已归档的会话是这一种请求错误（界面按它提示）
                Err(error) if error.code == "gateway/bad-request" => {
                    Err(ApiError::new("workspace/session-archived", error.message).into())
                }
                Err(error) => Err(api_error(error)),
            }
        })
    }

    fn unpin_session(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        self.with(move |registry| async move {
            registry
                .unpin_session(&session_id)
                .await
                .map(drop)
                .map_err(api_error)
        })
    }

    fn resolve_by_path(
        &self,
        _caller: &Caller,
        path: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<Workspace>>> {
        self.with(move |registry| async move {
            Ok(registry
                .resolve_by_path(&path)
                .map_err(api_error)?
                .map(workspace))
        })
    }

    fn archived_session_ids(
        &self,
        _caller: &Caller,
    ) -> BoxFuture<'static, anyhow::Result<Vec<String>>> {
        self.with(|registry| async move {
            let (archived, _) = registry.session_sets().map_err(api_error)?;
            Ok(archived)
        })
    }

    fn pinned_session_ids(
        &self,
        _caller: &Caller,
    ) -> BoxFuture<'static, anyhow::Result<Vec<String>>> {
        self.with(|registry| async move {
            let (_, pinned) = registry.session_sets().map_err(api_error)?;
            Ok(pinned)
        })
    }
}
