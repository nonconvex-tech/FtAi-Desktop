//! 每轮改动（宿主协议方法 `ftaiWorkspaceChanges.contents`），照 0.12 的 `@ftai/plugin-workspace-changes`
//! （派生自 `workspace-changes`）：对话里的本轮改动卡片、生成文件卡片与审阅面板「上一轮」读两侧全文。
//!
//! - 记录方式照 0.12：轮次开始与结束各做一次 git 工作树快照（[`git`]，私有 index 与对象库，不碰仓库），
//!   文件工具改动前后各存一份整文件副本（[`capture`]），补上 git 覆盖不到的文件。快照对象与副本存在
//!   `FTAI_HOST_HOME/workspace-changes/<会话 id>/`，会话释放时不删；记录写进会话日志（`plugin:ftai/workspace-changes`）。
//!   挂到轮次与文件工具上的记录器见 [`recording`]。
//! - 读取（[`contents`]）由界面触发、只读，不经模型，所以不进沙箱、不走审批；数据导入经
//!   [`WorkspaceChanges::save_content`] 存旧版记录的两侧内容。

pub mod capture;
pub mod compare;
pub mod contents;
pub mod git;
pub mod numstat;
pub mod paths;
pub mod recording;
pub mod types;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use ftai_agent::fs::FS;
use ftai_agent::remote::ENGINE;
use ftai_ext::SessionDeleted;
use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_remote::{REMOTE, RemoteError};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::OnceCell;

use crate::capture::{Capture, store_content};
use crate::contents::{ContentsEnvironment, read_file_contents, session_directory};
use crate::git::{GitLimits, GitRunner};
use crate::recording::Recording;
use crate::types::{
    WORKSPACE_CHANGES_RECORD, WorkspaceContentSource, WorkspaceFileContents,
    WorkspaceFileContentsParams,
};

/// 每轮改动服务（数据导入经它存旧版改动记录的两侧内容）。
pub const WORKSPACE_CHANGES: ServiceKey<WorkspaceChanges> = ServiceKey::new("ftaiWorkspaceChanges");

/// 上限与存储位置，缺省值同 0.12。非法的上限在加载时报错。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// 宿主数据目录（`FTAI_HOST_HOME`）：会话日志在 `sessions/`，存储默认在 `workspace-changes/`。
    pub home: PathBuf,
    #[serde(default = "defaults::timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default = "defaults::output_max_bytes")]
    pub output_max_bytes: usize,
    #[serde(default = "defaults::max_files")]
    pub max_files: usize,
    #[serde(default = "defaults::max_file_bytes")]
    pub max_file_bytes: usize,
    #[serde(default = "defaults::diff_timeout_ms")]
    pub diff_timeout_ms: u64,
    /// 存储根目录；默认 `FTAI_HOST_HOME/workspace-changes`，测试指到临时目录。
    #[serde(default)]
    pub root: Option<PathBuf>,
}

mod defaults {
    pub fn timeout_ms() -> u64 {
        30_000
    }
    pub fn output_max_bytes() -> usize {
        8 * 1024 * 1024
    }
    pub fn max_files() -> usize {
        500
    }
    pub fn max_file_bytes() -> usize {
        2 * 1024 * 1024
    }
    pub fn diff_timeout_ms() -> u64 {
        100
    }
}

impl Config {
    pub fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.timeout_ms > 0
                && self.output_max_bytes > 0
                && self.max_files > 0
                && self.max_file_bytes > 0
                && self.diff_timeout_ms > 0,
            "workspace-changes limits must be positive"
        );
        Ok(())
    }
}

pub struct WorkspaceChanges {
    root: PathBuf,
    max_file_bytes: usize,
    /// 一条记录最多列的文件数（`total` 仍是完整的数目）。
    max_files: usize,
    /// 行对比的时限，超时按整份替换计。
    diff_timeout: Duration,
    limits: GitLimits,
    /// 宿主数据目录：按序号读会话日志里的记录。
    home: PathBuf,
    /// 解析一次的 git；没有 git 时为 None。
    git: OnceCell<Option<GitRunner>>,
}

impl WorkspaceChanges {
    pub fn new(config: &Config) -> WorkspaceChanges {
        WorkspaceChanges {
            root: config
                .root
                .clone()
                .unwrap_or_else(|| config.home.join("workspace-changes")),
            max_file_bytes: config.max_file_bytes,
            max_files: config.max_files,
            diff_timeout: Duration::from_millis(config.diff_timeout_ms),
            limits: GitLimits {
                timeout: Duration::from_millis(config.timeout_ms),
                output_max_bytes: config.output_max_bytes,
            },
            home: config.home.clone(),
            git: OnceCell::new(),
        }
    }

    async fn git(&self) -> Option<&GitRunner> {
        self.git
            .get_or_init(|| async {
                let git = GitRunner::locate(self.limits).await;
                if git.is_none() {
                    tracing::info!(
                        "workspace-changes: git is unavailable; only file-tool edits are summarized"
                    );
                }
                git
            })
            .await
            .as_ref()
    }

    /// 把一侧内容存成会话的整文件副本，返回记录里写的位置。宿主内调用，不经宿主协议：数据导入把旧版改动记录还原出的
    /// 内容存进来，记录照本插件的格式写进导入的会话。规则同文件工具改动时的副本：超过单文件上限的不存、
    /// 同样的内容只存一份，重复调用得到同一个位置。
    pub fn save_content(
        &self,
        session_id: &str,
        content: &[u8],
    ) -> anyhow::Result<WorkspaceContentSource> {
        let directory = session_directory(&self.root, session_id).ok_or_else(|| {
            anyhow::anyhow!(
                "workspace-changes: session id {session_id:?} cannot name a storage directory"
            )
        })?;
        Ok(
            match store_content(content, &directory.join("captures"), self.max_file_bytes)? {
                Capture::Absent => WorkspaceContentSource::Absent,
                Capture::Oversized => WorkspaceContentSource::Oversized,
                Capture::File { file, binary } => WorkspaceContentSource::Capture {
                    id: file
                        .file_name()
                        .map(|name| name.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                    binary,
                },
            },
        )
    }

    /// 记录里一个文件轮次开始与结束时的全文；会话或记录不存在、不是本插件的记录、下标越界或内容已经读不出来时为 None。
    pub async fn contents(
        &self,
        params: &WorkspaceFileContentsParams,
    ) -> Result<Option<WorkspaceFileContents>, RemoteError> {
        let session_id = params.session_id.clone();
        let home = self.home.clone();
        let seq = params.seq;
        let record = tokio::task::spawn_blocking(move || {
            let store = ftai_session::SessionStore::new(&home);
            store.read(&session_id).map(|loaded| {
                loaded.and_then(|loaded| loaded.events.into_iter().find(|event| event.seq == seq))
            })
        })
        .await
        .map_err(RemoteError::internal)?
        .map_err(RemoteError::from)?;
        // 只认本插件写的、标了 ignorable 的记录
        let Some(event) =
            record.filter(|event| event.kind == WORKSPACE_CHANGES_RECORD && event.ignorable)
        else {
            return Ok(None);
        };
        let git = self.git().await;
        let env = ContentsEnvironment {
            root: &self.root,
            git,
            max_file_bytes: self.max_file_bytes,
        };
        read_file_contents(&event.data, params.index, &env)
            .await
            .map_err(RemoteError::internal)
    }
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new(
        "workspace-changes",
        |ctx: Context, config: Config| async move {
            config.validate()?;
            let remote = ctx
                .get(REMOTE)
                .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
            let engine = ctx
                .get(ENGINE)
                .ok_or_else(|| anyhow::anyhow!("agent engine is not provided"))?;
            let fs = ctx
                .get(FS)
                .ok_or_else(|| anyhow::anyhow!("file service is not provided"))?;
            let service = Arc::new(WorkspaceChanges::new(&config));
            ctx.provide(WORKSPACE_CHANGES, service.clone())?;
            let cleanup_root = service.root.clone();
            ctx.on::<SessionDeleted, _, _>(move |session_ids: Vec<String>| {
                let root = cleanup_root.clone();
                async move {
                    let _ = tokio::task::spawn_blocking(move || {
                        for id in session_ids {
                            let Some(dir) = session_directory(&root, &id) else {
                                continue;
                            };
                            if let Err(error) = std::fs::remove_dir_all(&dir)
                                && error.kind() != std::io::ErrorKind::NotFound
                            {
                                tracing::warn!(
                                    session = id,
                                    "workspace-changes: removing session directory failed: {error}"
                                );
                            }
                        }
                    })
                    .await;
                }
            });
            recording::attach(
                &ctx,
                Recording::new(&ctx, service.clone(), engine, &config.home),
                fs,
            );
            remote.call(
                &ctx,
                "ftaiWorkspaceChanges.contents",
                move |params: WorkspaceFileContentsParams| {
                    let service = service.clone();
                    async move {
                        service
                            .contents(&params)
                            .await
                            .map(|contents| json!(contents))
                    }
                },
            )?;
            Ok(())
        },
    )
    .inject(&[ENGINE.name(), FS.name()])
}
