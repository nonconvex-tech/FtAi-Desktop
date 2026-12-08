//! 用户终端（宿主协议方法 `terminal.*`），照 0.12 的 `@ftai/plugin-terminal-controller`（派生自 `api-terminal-controller`）：
//! 右栏与底部面板里的终端，会话名下、可断开重连、无人值守时保守回收。
//!
//! - 方法按名字收参数，都带 `sessionId`：0.12 按会话路由（会打开会话），这里只按会话 id 归属，不打开会话
//!   （[`controller`] 文件头）。
//! - 起终端的目录：Agent 核心记下的会话当前工作目录（[`SessionWorkingDirectories`]）。
//! - 会话归档（`workspace/session-stop`）时结束它的终端；插件停用（含「功能」页停用终端：这一行绑着本插件）时结束全部终端。

pub mod abort;
pub mod controller;
pub mod follower;
pub mod process;
pub mod retention;
pub mod screen;
pub mod shells;
pub mod terminal;
pub mod types;

use std::path::PathBuf;
use std::sync::Arc;

use ftai_agent::engine::Engine;
use ftai_agent::remote::ENGINE;
use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_plugin_workspace::types::{SessionActivityRequest, WorkspaceSessionStop};
use ftai_remote::{REMOTE, RemoteError};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde::Deserialize;

use crate::abort::Abort;
use crate::controller::{Config, SessionDirectories, TerminalController};
use crate::process::PtyLauncher;
use crate::shells::WindowsDirs;
use crate::types::TerminalCreateRequest;

/// 会话的当前工作目录，取自 Agent 核心（最近一次切换的，没有就用会话头里的；不在内存里的会话由核心从磁盘读出）。
/// 会话还不存在时用宿主的当前目录（同没有指定目录的新会话）。
pub struct SessionWorkingDirectories {
    engine: Arc<Engine>,
    fallback: PathBuf,
}

impl SessionWorkingDirectories {
    pub fn new(engine: Arc<Engine>, fallback: PathBuf) -> SessionWorkingDirectories {
        SessionWorkingDirectories { engine, fallback }
    }
}

impl SessionDirectories for SessionWorkingDirectories {
    fn current(&self, session_id: &str) -> String {
        match self.engine.session(session_id) {
            Ok(Some(session)) => self.engine.working_directory(&session),
            _ => self.fallback.clone(),
        }
        .to_string_lossy()
        .into_owned()
    }

    /// 起进程前经核心只读地取目录（判断同 0.12 的 `ensure`）：不在时退回项目目录，托管 worktree 下的不在了或会话日志
    /// 读不出来时报错、起不了终端。终端不写会话：对话可能在另一个宿主上跑，那一笔变化由持有会话的宿主在下一步记。
    /// 还不存在的会话用宿主的目录，只确认它还在。
    fn ensure(&self, session_id: &str) -> BoxFuture<'static, Result<String, RemoteError>> {
        let (engine, fallback) = (self.engine.clone(), self.fallback.clone());
        let session = self.engine.session(session_id);
        async move {
            match session.map_err(RemoteError::internal)? {
                Some(session) => engine
                    .resolve_working_directory(&session)
                    .await
                    .map(|directory| directory.to_string_lossy().into_owned())
                    .map_err(RemoteError::internal),
                None if fallback.is_dir() => Ok(fallback.to_string_lossy().into_owned()),
                None => Err(RemoteError::internal(format!(
                    "Session working directory is unavailable: {}",
                    fallback.display()
                ))),
            }
        }
        .boxed()
    }
}

/// 宿主组合给出的配置：终端的上限与环境变量（同 0.12 组合包里的那一行）。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginConfig {
    #[serde(flatten)]
    terminal: Config,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionParams {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateParams {
    session_id: String,
    #[serde(flatten)]
    request: TerminalCreateRequest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TerminalParams {
    session_id: String,
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FollowParams {
    session_id: String,
    id: String,
    attachment_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WriteParams {
    session_id: String,
    id: String,
    attachment_id: String,
    data: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResizeParams {
    session_id: String,
    id: String,
    attachment_id: String,
    cols: f64,
    rows: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenameParams {
    session_id: String,
    id: String,
    title: String,
}

/// 请求被丢掉（界面断开或取消）时置位，分配随之清理。
struct CancelOnDrop(Abort);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.abort("request cancelled");
    }
}

/// 一次性的流：出错时只回这个错误。
fn failed_stream<T: Send + 'static>(
    error: RemoteError,
) -> futures::stream::BoxStream<'static, Result<T, RemoteError>> {
    futures::StreamExt::boxed(futures::stream::once(async move { Err(error) }))
}

/// 用户终端控制器服务（供宿主查询当前存活 PTY 数量等只读诊断信息）。
pub const TERMINAL_CONTROLLER: ServiceKey<TerminalController> =
    ServiceKey::new("terminalController");

pub fn plugin() -> PluginSpec {
    PluginSpec::new(
        "terminal-controller",
        |ctx: Context, config: PluginConfig| async move {
            config.terminal.validate()?;
            let remote = ctx
                .get(REMOTE)
                .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
            let engine = ctx
                .get(ENGINE)
                .ok_or_else(|| anyhow::anyhow!("agent engine is not provided"))?;
            // 没有指定目录的会话的默认目录就是宿主的当前目录（主进程按此拉起，同 Agent 核心）
            let directories = Arc::new(SessionWorkingDirectories::new(
                engine,
                std::env::current_dir()?,
            ));
            let controller = TerminalController::new(
                config.terminal,
                Arc::new(PtyLauncher),
                directories,
                WindowsDirs::from_env(),
            );
            ctx.provide(TERMINAL_CONTROLLER, controller.clone())?;

            let disposing = controller.clone();
            ctx.effect(move || {
                // 撤销是同步的：清理放到后台跑完（宿主退出时关掉主端，shell 也会收到挂断）
                tokio::spawn(async move {
                    if let Err(error) = disposing.dispose().await {
                        tracing::error!("{}", error.message);
                    }
                });
            });
            // 宿主没有客户端连着了（桌面端退出）：终端只给界面用，没人看得到，结束它们，同以前宿主随桌面端退出
            let closing = controller.clone();
            ftai_ext::presence::follow(&ctx, ftai_ext::presence::Tier::attended, move |attended| {
                let controller = closing.clone();
                async move {
                    if !attended && let Err(error) = controller.close_all().await {
                        tracing::warn!("terminals were not all closed: {}", error.message);
                    }
                }
            });
            let archived = controller.clone();
            ctx.on::<WorkspaceSessionStop, _, _>(move |request: SessionActivityRequest| {
                let controller = archived.clone();
                async move {
                    let session_id = request.session_id;
                    if let Err(error) = controller.dispose_session(&session_id).await {
                        tracing::warn!(
                            "terminals of archived session '{session_id}' were not all closed: {}",
                            error.message
                        );
                    }
                    Ok(())
                }
            });

            let shared = controller.clone();
            remote.call(
                &ctx,
                "terminal.environment",
                move |params: SessionParams| {
                    let controller = shared.clone();
                    async move { Ok::<_, RemoteError>(controller.environment(&params.session_id)) }
                },
            )?;
            let shared = controller.clone();
            remote.call(&ctx, "terminal.shells", move |_params: SessionParams| {
                let controller = shared.clone();
                async move { controller.shells().await }
            })?;
            let shared = controller.clone();
            remote.call(&ctx, "terminal.list", move |params: SessionParams| {
                let controller = shared.clone();
                async move { Ok::<_, RemoteError>(controller.list(&params.session_id)) }
            })?;
            let shared = controller.clone();
            remote.call(&ctx, "terminal.create", move |params: CreateParams| {
                let controller = shared.clone();
                async move {
                    let cancel = CancelOnDrop(Abort::new());
                    let created = controller
                        .create(&params.session_id, params.request, cancel.0.clone())
                        .await;
                    // 已经落定：之后不再算作取消
                    std::mem::forget(cancel);
                    created
                }
            })?;
            let shared = controller.clone();
            remote.stream(
                &ctx,
                "terminal.retain",
                move |params: TerminalParams| match shared.retain(&params.session_id, &params.id) {
                    Ok(stream) => stream,
                    Err(error) => failed_stream(error),
                },
            )?;
            let shared = controller.clone();
            remote.stream(
                &ctx,
                "terminal.follow",
                move |params: FollowParams| match shared.follow(
                    &params.session_id,
                    &params.id,
                    &params.attachment_id,
                ) {
                    Ok(stream) => stream,
                    Err(error) => failed_stream(error),
                },
            )?;
            let shared = controller.clone();
            remote.call(&ctx, "terminal.write", move |params: WriteParams| {
                let controller = shared.clone();
                async move {
                    controller
                        .write(
                            &params.session_id,
                            &params.id,
                            &params.attachment_id,
                            params.data,
                        )
                        .await
                }
            })?;
            let shared = controller.clone();
            remote.call(&ctx, "terminal.resize", move |params: ResizeParams| {
                let controller = shared.clone();
                async move {
                    controller
                        .resize(
                            &params.session_id,
                            &params.id,
                            &params.attachment_id,
                            params.cols,
                            params.rows,
                        )
                        .await
                }
            })?;
            let shared = controller.clone();
            remote.call(&ctx, "terminal.rename", move |params: RenameParams| {
                let controller = shared.clone();
                async move { controller.rename(&params.session_id, &params.id, &params.title) }
            })?;
            let shared = controller.clone();
            remote.call(&ctx, "terminal.close", move |params: TerminalParams| {
                let controller = shared.clone();
                async move { controller.close(&params.session_id, &params.id).await }
            })?;
            Ok(())
        },
    )
    .inject(&[ENGINE.name()])
}
