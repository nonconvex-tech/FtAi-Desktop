//! 工作区 git（宿主协议方法 `ftaiGit.*`）与应用托管的 worktree（`ftaiWorktree.*`），照 0.12 的 `@ftai/plugin-git`
//! （取代旧版 app-server 的 `git/*` 与 `worktree/*`）。
//!
//! 由界面的操作触发（审阅面板、新对话的分支选择、交接菜单、侧栏悬停卡），不经模型，所以不进沙箱、不走审批，
//! 与用户在命令行里执行一致。用户主目录不允许当作仓库操作。
//!
//! git 命令同步执行，每个调用放到阻塞线程上；交接的事务另起阻塞任务跑完，界面断开只是不再读帧。

pub mod parse;
pub mod paths;
pub mod repo;
pub mod runner;
pub mod types;
pub mod workspace;
pub mod worktree;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use ftai_ext::{ApiError, Caller, FTAI_WORKTREES_API, FtaiWorktree, FtaiWorktreesApi};
use ftai_framework::{Context, PluginSpec};
use ftai_remote::{REMOTE, RemoteError};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde::Deserialize;

use crate::types::{
    GitBranchCreateParams, GitCheckoutParams, GitCommitParams, GitComparisonDiffParams,
    GitComparisonStatusPageParams, GitDiffParams, GitDiscardParams, GitFileVersionsParams,
    GitPatchParams, GitPathParams, GitStatusPageParams, WorktreeConversationCwdStateParams,
    WorktreeCreateParams, WorktreeEnsureConversationCwdParams, WorktreeHandoffContext,
    WorktreeHandoffExecuteParams, WorktreeHandoffFailure, WorktreeHandoffFailureReason,
    WorktreeHandoffFrame, WorktreeHandoffPreflightParams, WorktreeHandoffRollback,
    WorktreeHandoffStage, WorktreeRef, WorktreeRemoveParams, WorktreeRestoreParams,
    WorktreeRetryCopyParams, WorktreeSnapshotParams, WorktreeSnapshotStateParams,
    WorktreeStateParams,
};
use crate::workspace::GitWorkspace;
use crate::worktree::handoff::{HandoffFailed, HandoffRunOptions, WorktreeHandoff};
use crate::worktree::manager::WorktreeManager;

/// 宿主组合给出的配置。
#[derive(Deserialize)]
struct Config {
    /// 宿主数据目录（`FTAI_HOST_HOME`）：托管的 worktree 在其下的 `worktrees`，交接的事务记录在 `worktree-handoffs`。
    home: PathBuf,
}

/// 0.12 只收一个路径的方法，这里按名字收。
#[derive(Deserialize)]
struct CwdParams {
    cwd: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectParams {
    project_path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorktreePathParams {
    worktree_path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TransactionParams {
    transaction_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PruneParams {
    known_transaction_ids: Vec<String>,
}

/// git 与文件操作都是阻塞调用：放到阻塞线程上，不占宿主的异步线程。
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, RemoteError> + Send + 'static,
) -> Result<T, RemoteError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(RemoteError::internal)?
}

/// 用户主目录：桌面端的默认会话目录，不允许当作仓库操作。
fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
}

/// 未预料的失败（不是交接自己报出的）按「执行失败、回滚情况未知」上报，界面保留写前意图，交给恢复收敛。
fn unexpected_failure(detail: String) -> WorktreeHandoffFailure {
    WorktreeHandoffFailure {
        reason: WorktreeHandoffFailureReason::StepFailed,
        stage: WorktreeHandoffStage::VerifyResult,
        detail,
        issue: None,
        rollback: WorktreeHandoffRollback {
            attempted: false,
            succeeded: false,
            errors: Vec::new(),
        },
    }
}

/// 登记一个阻塞方法：`$service` 在闭包里按同名克隆，`$body` 在阻塞线程上执行。
macro_rules! blocking_call {
    ($remote:expr, $ctx:expr, $name:literal, $service:ident, |$params:ident: $ty:ty| $body:expr) => {{
        let shared = $service.clone();
        $remote.call(&$ctx, $name, move |$params: $ty| {
            let $service = shared.clone();
            blocking(move || $body)
        })?;
    }};
}

/// 内部服务 `ftaiWorktrees`：一方插件建、删托管 worktree，与界面同一个 [`WorktreeManager`]。
struct PluginWorktrees(Arc<WorktreeManager>);

/// `ApiError` 只收静态码：插件要区分的几种逐个列出，其余归为建或删失败。
fn worktree_code(error: &RemoteError, fallback: &'static str) -> &'static str {
    match error.code.as_str() {
        "ftai-worktree/branch-exists" => "ftai-worktree/branch-exists",
        "ftai-worktree/branch-invalid" => "ftai-worktree/branch-invalid",
        "ftai-worktree/dirty" => "ftai-worktree/dirty",
        _ => fallback,
    }
}

impl FtaiWorktreesApi for PluginWorktrees {
    fn create(
        &self,
        _caller: &Caller,
        project_path: String,
        branch: String,
    ) -> BoxFuture<'static, anyhow::Result<FtaiWorktree>> {
        let manager = self.0.clone();
        async move {
            blocking(move || {
                // 起点取默认分支：工单从团队的主线出发，不跟着用户本地正检出的分支走
                let base = repo::default_branch(Path::new(&project_path))
                    .unwrap_or_else(|| "HEAD".to_owned());
                manager.create(&WorktreeCreateParams {
                    project_path,
                    base_branch: base,
                    include_local_changes: None,
                    worktree_name: None,
                    branch_name: Some(branch),
                })
            })
            .await
            .map(|created| FtaiWorktree {
                path: created.worktree_path,
                branch: created.branch,
                base_branch: created.base_branch,
                project_path: created.project_path,
                head_commit: created.head_commit,
            })
            .map_err(|error| {
                ApiError::new(
                    worktree_code(&error, "ftai-worktree/create-failed"),
                    error.message,
                )
                .into()
            })
        }
        .boxed()
    }

    fn remove(
        &self,
        _caller: &Caller,
        project_path: String,
        worktree_path: String,
        branch: String,
        force: bool,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let manager = self.0.clone();
        async move {
            blocking(move || {
                manager.remove(&WorktreeRemoveParams {
                    worktree: WorktreeRef {
                        project_path,
                        worktree_path,
                        branch,
                    },
                    force: Some(force),
                })
            })
            .await
            .map_err(|error| {
                ApiError::new(
                    worktree_code(&error, "ftai-worktree/remove-failed"),
                    error.message,
                )
                .into()
            })
        }
        .boxed()
    }
}

/// 插件：登记 `ftaiGit.*` 与 `ftaiWorktree.*`。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("git", |ctx: Context, config: Config| async move {
        let remote = ctx
            .get(REMOTE)
            .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
        let protected_root = home_dir();
        let git = Arc::new(GitWorkspace::new(protected_root.clone()));
        let worktrees = config.home.join("worktrees");
        let manager = Arc::new(WorktreeManager::new(
            worktrees.clone(),
            protected_root.clone(),
        ));
        ctx.provide(
            FTAI_WORKTREES_API,
            Arc::new(PluginWorktrees(manager.clone())) as Arc<dyn FtaiWorktreesApi>,
        )?;
        let handoff = Arc::new(WorktreeHandoff::new(
            worktrees,
            config.home.join("worktree-handoffs"),
            protected_root,
        ));

        blocking_call!(remote, ctx, "ftaiGit.probe", git, |params: CwdParams| Ok(
            git.probe(&params.cwd)
        ));
        blocking_call!(
            remote,
            ctx,
            "ftaiGit.initialize",
            git,
            |params: CwdParams| git.initialize(&params.cwd)
        );
        blocking_call!(remote, ctx, "ftaiGit.status", git, |params: CwdParams| git
            .status(&params.cwd));
        blocking_call!(
            remote,
            ctx,
            "ftaiGit.statusPage",
            git,
            |params: GitStatusPageParams| git.status_page(&params)
        );
        blocking_call!(remote, ctx, "ftaiGit.diff", git, |params: GitDiffParams| {
            git.diff(&params)
        });
        blocking_call!(
            remote,
            ctx,
            "ftaiGit.fileVersions",
            git,
            |params: GitFileVersionsParams| git.file_versions(&params)
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiGit.comparisonOptions",
            git,
            |params: CwdParams| git.comparison_options(&params.cwd)
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiGit.comparisonStatusPage",
            git,
            |params: GitComparisonStatusPageParams| { git.comparison_status_page(&params) }
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiGit.comparisonDiff",
            git,
            |params: GitComparisonDiffParams| git.comparison_diff(&params)
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiGit.patch",
            git,
            |params: GitPatchParams| git.patch(&params)
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiGit.stage",
            git,
            |params: GitPathParams| git.stage(&params)
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiGit.unstage",
            git,
            |params: GitPathParams| git.unstage(&params)
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiGit.discard",
            git,
            |params: GitDiscardParams| git.discard(&params)
        );
        blocking_call!(remote, ctx, "ftaiGit.stageAll", git, |params: CwdParams| {
            git.stage_all(&params.cwd)
        });
        blocking_call!(
            remote,
            ctx,
            "ftaiGit.unstageAll",
            git,
            |params: CwdParams| git.unstage_all(&params.cwd)
        );
        // 直接提交不属于任何会话，不能把别的会话最近用过的模型算作共同作者。
        let commit_ctx = ctx.clone();
        let committing = git.clone();
        remote.call(&ctx, "ftaiGit.commit", move |params: GitCommitParams| {
            let git = committing.clone();
            let trailer = commit_ctx
                .get(ftai_ext::GIT_COMMIT_TRAILER)
                .and_then(|trailer| trailer(&params.message));
            blocking(move || git.commit(&params, trailer.as_deref()))
        })?;
        blocking_call!(
            remote,
            ctx,
            "ftaiGit.checkout",
            git,
            |params: GitCheckoutParams| git.checkout(&params)
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiGit.createBranch",
            git,
            |params: GitBranchCreateParams| git.create_branch(&params)
        );

        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.create",
            manager,
            |params: WorktreeCreateParams| manager.create(&params)
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.retryCopy",
            manager,
            |params: WorktreeRetryCopyParams| { manager.retry_copy(&params) }
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.state",
            manager,
            |params: WorktreeStateParams| manager.state(&params)
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.eligibility",
            manager,
            |params: ProjectParams| { manager.eligibility(&params.project_path) }
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.snapshot",
            manager,
            |params: WorktreeSnapshotParams| manager.snapshot(&params)
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.snapshotState",
            manager,
            |params: WorktreeSnapshotStateParams| { Ok(manager.snapshot_state(&params)) }
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.conversationCwdState",
            manager,
            |params: WorktreeConversationCwdStateParams| {
                Ok(manager.conversation_cwd_state(&params))
            }
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.ensureConversationCwd",
            manager,
            |params: WorktreeEnsureConversationCwdParams| {
                manager.ensure_conversation_cwd(&params)
            }
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.restore",
            manager,
            |params: WorktreeRestoreParams| manager.restore(&params)
        );
        // 不叫 `remove`：界面一侧的命名空间服务自己有 `remove` 方法，同名会让整个命名空间挂不上（同 0.12）
        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.removeWorktree",
            manager,
            |params: WorktreeRemoveParams| { manager.remove(&params) }
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.forceRemoveDir",
            manager,
            |params: WorktreePathParams| { manager.force_remove_dir(&params.worktree_path) }
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.listManaged",
            manager,
            |_params: ()| manager.list_managed()
        );
        blocking_call!(remote, ctx, "ftaiWorktree.root", manager, |_params: ()| {
            Ok(paths::display(manager.root()))
        });

        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.handoffTargets",
            handoff,
            |params: WorktreeHandoffContext| { handoff.targets(&params) }
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.handoffPreflight",
            handoff,
            |params: WorktreeHandoffPreflightParams| { handoff.preflight(&params) }
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.handoffRecover",
            handoff,
            |params: TransactionParams| {
                handoff
                    .recover(&params.transaction_id)
                    .map_err(|HandoffFailed(failure)| {
                        RemoteError::new("ftai-worktree/handoff-failed", failure.detail.clone())
                            .with_details(serde_json::to_value(&failure).unwrap_or_default())
                    })
            }
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.handoffAcknowledge",
            handoff,
            |params: TransactionParams| { handoff.acknowledge(&params.transaction_id) }
        );
        blocking_call!(
            remote,
            ctx,
            "ftaiWorktree.handoffPrune",
            handoff,
            |params: PruneParams| { handoff.prune(&params.known_transaction_ids) }
        );

        // 依次推各步骤的开始与完成，最后推结果或失败后结束。事务在单独的阻塞任务里跑完，与流的生命周期无关：
        // 界面断开（刷新、连接中断）只是不再读帧，不会中断事务；中断的交接由界面下次启动时按事务记录收敛
        let executing = handoff.clone();
        remote.stream(
            &ctx,
            "ftaiWorktree.handoffExecute",
            move |params: WorktreeHandoffExecuteParams| {
                let (frames, receiver) = tokio::sync::mpsc::unbounded_channel();
                let handoff = executing.clone();
                tokio::task::spawn_blocking(move || {
                    let progress = frames.clone();
                    let mut on_progress = move |stage, completed, moved_changes| {
                        let _ = progress.send(WorktreeHandoffFrame::Progress {
                            stage,
                            completed,
                            moved_changes,
                        });
                    };
                    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        handoff.execute(
                            &params,
                            HandoffRunOptions {
                                on_progress: Some(&mut on_progress),
                                fail_after: None,
                            },
                        )
                    }));
                    let last = match outcome {
                        Ok(Ok(result)) => WorktreeHandoffFrame::Completed { result },
                        Ok(Err(HandoffFailed(failure))) => WorktreeHandoffFrame::Failed { failure },
                        Err(_) => WorktreeHandoffFrame::Failed {
                            failure: unexpected_failure("worktree handoff panicked".to_owned()),
                        },
                    };
                    let _ = frames.send(last);
                });
                futures::stream::unfold(receiver, |mut receiver| async move {
                    receiver
                        .recv()
                        .await
                        .map(|frame| (Ok::<_, RemoteError>(frame), receiver))
                })
            },
        )?;
        Ok(())
    })
}
