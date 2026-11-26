//! 记录器（0.12 的 `recording.ts` 与 `recorder.ts`）：每个顶层会话一个记录器，按顺序做轮次开始的快照、文件工具改动前的
//! 整文件副本、结束时的对比与追加记录。工具执行前等排队的这些做完，快照与副本不会和改动交错。
//!
//! 与 0.12 的差别都在时机上，由 Rust 宿主的扩展点决定：
//! - 轮次开始挂在 `agent/pre-step`：`session/event` 由每个会话一个任务异步分发，不保证在第一个工具之前到达。这一轮第一次
//!   pre-step 时开始记录、取当前工作目录（核心此时已确认过目录还在）。
//! - 「这一轮跑过工具没有」按 `tools/pre-execute` 计数，不看 `tool/result` 的序号：轮次停止的钩子运行时，异步分发的
//!   `tool/result` 可能还没到。
//! - 上一轮到下一轮开始时还没收尾（取消或出错结束、`turn/end` 晚到），先替它记录再开始新一轮，下一轮的改动不会算进去。
//! - 会话从内存卸下（`session/disposed`，空闲之后）时丢掉它的记录器：排着的工作做完后任务结束，再进内存时下一轮重新建。
//!   存储一直保留，记录要靠它读两侧内容。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use ftai_agent::engine::Engine;
use ftai_agent::fs::FileSystem;
use ftai_ext::{
    FsEditIntentPoint, FsWriteIntentPoint, PreStepPoint, SessionDisposed, SessionEventPoint,
    ToolsPreExecute, TurnStoppingPoint,
};
use ftai_framework::Context;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, oneshot};

use crate::WorkspaceChanges;
use crate::capture::{Capture, capture_file, same_capture};
use crate::compare::compare_text;
use crate::contents::session_directory;
use crate::git::{
    GitWorkspace, diff_trees, gitlink_paths, ignored_paths, locate_git_workspace, snapshot_tree,
};
use crate::paths::{
    canonical_path, default_temporary_candidates, display_path_of, durable_path_of, is_inside,
    is_temporary_path, temporary_roots, to_posix,
};
use crate::types::{
    WORKSPACE_CHANGES_RECORD, WorkspaceChangeStatus, WorkspaceChangedFile, WorkspaceContentSource,
};

/// 挂上轮次、工具与文件改动的监听；都挂在插件的作用域上，停用时撤销。
pub fn attach(ctx: &Context, recording: Arc<Recording>, fs: Arc<FileSystem>) {
    let shared = recording.clone();
    ctx.on_waterfall_prepend::<PreStepPoint, _, _>(move |input, next| {
        shared.step(&input.agent.id, input.turn);
        next.run(input)
    });
    let shared = recording.clone();
    ctx.on_waterfall_prepend::<ToolsPreExecute, _, _>(move |exec, next| {
        let recorder = shared.recorder(&exec.agent.id);
        async move {
            if let Some(recorder) = recorder {
                recorder.dispatched();
                recorder.settled().await;
            }
            next.run(exec).await
        }
    });
    // 文件工具改动之前：决定交给后面的监听者（先读后改），之后存下原文件
    let (shared, files) = (recording.clone(), fs.clone());
    ctx.on_waterfall_prepend::<FsWriteIntentPoint, _, _>(move |intent, next| {
        let (shared, files) = (shared.clone(), files.clone());
        async move {
            let decision = next.run(intent.clone()).await;
            shared
                .before_mutation(
                    intent.execution.as_ref(),
                    files.process_path(&intent.target),
                )
                .await;
            decision
        }
    });
    let shared = recording.clone();
    ctx.on_waterfall_prepend::<FsEditIntentPoint, _, _>(move |intent, next| {
        let (shared, files) = (shared.clone(), fs.clone());
        async move {
            let decision = next.run(intent.clone()).await;
            shared
                .before_mutation(
                    intent.execution.as_ref(),
                    files.process_path(&intent.target),
                )
                .await;
            decision
        }
    });
    // 正常停止：在 turn/end 之前记下这一轮
    let shared = recording.clone();
    ctx.on::<TurnStoppingPoint, _, _>(move |stop| {
        let recorder = shared.recorder(&stop.agent.id);
        async move {
            if let Some(recorder) = recorder {
                recorder.stopping(stop.turn).await;
            }
            Ok(())
        }
    });
    // 取消或出错结束的轮次不经过停止钩子，在 turn/end 之后记
    let shared = recording.clone();
    ctx.on::<SessionEventPoint, _, _>(move |notice| {
        if notice.event["type"] == "turn/end"
            && let Some(turn) = notice.event["data"]["turn"].as_u64()
            && let Some(recorder) = shared.recorder(&notice.session_id)
        {
            recorder.end(turn);
        }
        async {}
    });
    // 会话的 session/event 都在卸下之前分发完，这一轮的收尾已经排进记录器的队列
    ctx.on::<SessionDisposed, _, _>(move |session_id: String| {
        recording.recorders.lock().unwrap().remove(&session_id);
        async {}
    });
}

/// 插件的全部记录器。
pub struct Recording {
    ctx: Context,
    service: Arc<WorkspaceChanges>,
    engine: Arc<Engine>,
    /// 读会话头判断要不要记录。
    store: ftai_session::SessionStore,
    /// 会话 id → 记录器；不记录的会话（子 agent、没有工作目录、id 做不了目录名）记为 None，不再查。会话卸下时摘掉。
    recorders: Mutex<HashMap<String, Option<Arc<TurnRecorder>>>>,
}

impl Recording {
    pub fn new(
        ctx: &Context,
        service: Arc<WorkspaceChanges>,
        engine: Arc<Engine>,
        home: &Path,
    ) -> Arc<Recording> {
        Arc::new(Recording {
            ctx: ctx.clone(),
            service,
            engine,
            store: ftai_session::SessionStore::new(home),
            recorders: Mutex::new(HashMap::new()),
        })
    }

    fn recorder(&self, session_id: &str) -> Option<Arc<TurnRecorder>> {
        self.recorders
            .lock()
            .unwrap()
            .get(session_id)
            .cloned()
            .flatten()
    }

    /// 一步开始之前：这一轮第一次到这里时开始记录。
    fn step(&self, session_id: &str, turn: u64) {
        let Some(recorder) = self.recorder_for(session_id) else {
            return;
        };
        if recorder.current_turn() == Some(turn) {
            return;
        }
        let Ok(Some(session)) = self.engine.session(session_id) else {
            return;
        };
        let directory = self.engine.working_directory(&session);
        recorder.start(turn, directory.to_string_lossy().into_owned());
    }

    /// 只记顶层会话：会话头带工作目录、不是子 agent（同 0.12 的 `eligible`）。会话头还读不到时下次再查。
    fn recorder_for(&self, session_id: &str) -> Option<Arc<TurnRecorder>> {
        if let Some(known) = self.recorders.lock().unwrap().get(session_id) {
            return known.clone();
        }
        let header = self.store.find(session_id)?.header;
        let eligible = header.cwd.is_some()
            && header.origin.as_deref() != Some("subagent")
            && header.delegation_depth == 0;
        let recorder = if !eligible {
            None
        } else if let Some(storage) = session_directory(&self.service.root, session_id) {
            Some(TurnRecorder::spawn(
                &self.ctx,
                session_id,
                storage,
                self.service.clone(),
                self.engine.clone(),
            ))
        } else {
            tracing::warn!(
                "workspace-changes: session id {session_id:?} cannot name a storage directory"
            );
            None
        };
        self.recorders
            .lock()
            .unwrap()
            .entry(session_id.to_owned())
            .or_insert(recorder)
            .clone()
    }

    /// 文件工具改动一个路径之前：存下它现在的内容，等存好再放行。不是工具调用发起的改动不记（同 0.12）。
    async fn before_mutation(&self, execution: Option<&ftai_ext::ToolExecution>, path: PathBuf) {
        let Some(recorder) = execution.and_then(|exec| self.recorder(&exec.agent.id)) else {
            return;
        };
        recorder.capture(path);
        recorder.settled().await;
    }
}

/// 一轮开始时解析出的路径，对比与显示都用它。
struct Paths {
    /// 这一轮的工作目录（调用方给出的写法），写进记录。
    directory: String,
    /// 规范化的工作目录：找仓库、算显示路径。
    cwd: PathBuf,
    /// 规范化的家目录，显示成 `~`。
    home: Option<PathBuf>,
    /// 工作区外这些目录下的文件（模型的草稿）不进摘要。
    temporary_roots: Vec<PathBuf>,
}

/// 轮次开始时的快照。
#[derive(Clone)]
enum Baseline {
    /// 不在仓库里或没有 git：只汇总文件工具的改动。
    Absent,
    /// 有仓库但快照失败：这一轮不记，不能当作没有仓库来汇总。
    Failed,
    Snapshot {
        workspace: GitWorkspace,
        tree: String,
    },
}

/// 一轮积累的状态；新的一轮换一份，旧轮次排队中的工作仍用自己的那份。
struct TurnState {
    turn: u64,
    /// 开始的工作解析出来之前为 None。
    paths: Option<Arc<Paths>>,
    baseline: Baseline,
    /// 文件工具这一轮第一次改动每个路径之前的内容，按规范化的绝对路径。
    captures: HashMap<PathBuf, Capture>,
    /// 这一轮派发的工具调用数。
    dispatched: u64,
    /// 上次尝试记录时的派发数；之后又跑过工具才在 turn/end 后再记一次。
    attempted_at: Option<u64>,
    /// 已经追加过这一轮的记录：之后为空的结果也要追加，取代前一条。
    recorded: bool,
}

impl TurnState {
    fn new(turn: u64) -> TurnState {
        TurnState {
            turn,
            paths: None,
            baseline: Baseline::Absent,
            captures: HashMap::new(),
            dispatched: 0,
            attempted_at: None,
            recorded: false,
        }
    }

    /// 上次尝试记录之后还跑过工具。
    fn pending(&self) -> bool {
        self.dispatched > self.attempted_at.unwrap_or(0)
    }
}

type Turn = Arc<Mutex<TurnState>>;
type Job = BoxFuture<'static, ()>;

/// 一个会话的记录器：排队的工作由一个任务按顺序执行，插件停用时随作用域取消。
pub struct TurnRecorder {
    session_id: String,
    /// 会话的持久存储（快照对象与整文件副本）。
    storage: PathBuf,
    service: Arc<WorkspaceChanges>,
    engine: Arc<Engine>,
    jobs: mpsc::UnboundedSender<Job>,
    /// 当前这一轮；收尾后为 None。
    current: Mutex<Option<Turn>>,
    /// 按规范化的工作目录缓存找到的仓库；不在仓库里的目录每轮重试。
    repositories: Mutex<HashMap<PathBuf, GitWorkspace>>,
}

impl TurnRecorder {
    fn spawn(
        ctx: &Context,
        session_id: &str,
        storage: PathBuf,
        service: Arc<WorkspaceChanges>,
        engine: Arc<Engine>,
    ) -> Arc<TurnRecorder> {
        let (jobs, mut queue) = mpsc::unbounded_channel::<Job>();
        ctx.spawn(async move {
            while let Some(job) = queue.recv().await {
                job.await;
            }
        });
        Arc::new(TurnRecorder {
            session_id: session_id.to_owned(),
            storage,
            service,
            engine,
            jobs,
            current: Mutex::new(None),
            repositories: Mutex::new(HashMap::new()),
        })
    }

    fn current(&self) -> Option<Turn> {
        self.current.lock().unwrap().clone()
    }

    fn current_turn(&self) -> Option<u64> {
        self.current().map(|state| state.lock().unwrap().turn)
    }

    /// 排进队列；失败只告警，这一轮不记，下一轮重来。
    fn enqueue(&self, task: impl Future<Output = Result<(), String>> + Send + 'static) {
        let _ = self.jobs.send(
            async move {
                if let Err(error) = task.await {
                    tracing::warn!("workspace-changes: {error}");
                }
            }
            .boxed(),
        );
    }

    /// 排队的工作都做完时返回；插件已停用时立即返回。
    async fn settled(&self) {
        let (done, wait) = oneshot::channel();
        if self
            .jobs
            .send(
                async move {
                    let _ = done.send(());
                }
                .boxed(),
            )
            .is_ok()
        {
            let _ = wait.await;
        }
    }

    /// 开始新的一轮：上一轮还没收尾时先替它记录，再排上这一轮开始时的快照。
    fn start(self: &Arc<Self>, turn: u64, directory: String) {
        let state = Arc::new(Mutex::new(TurnState::new(turn)));
        let previous = self.current.lock().unwrap().replace(state.clone());
        if let Some(previous) = previous
            && previous.lock().unwrap().pending()
        {
            let recorder = self.clone();
            self.enqueue(async move { recorder.record(&previous).await });
        }
        let recorder = self.clone();
        self.enqueue(async move { recorder.baseline(&state, directory).await });
    }

    /// 一次工具调用即将执行。
    fn dispatched(&self) {
        if let Some(state) = self.current() {
            state.lock().unwrap().dispatched += 1;
        }
    }

    /// 排上文件工具要改的路径的副本；同一轮只存第一次改动之前的。调用方随后等 [`TurnRecorder::settled`]。
    fn capture(self: &Arc<Self>, path: PathBuf) {
        let Some(state) = self.current() else {
            return;
        };
        let recorder = self.clone();
        self.enqueue(async move {
            if state.lock().unwrap().paths.is_none() {
                return Ok(());
            }
            let absolute = canonical_path(&path);
            if state.lock().unwrap().captures.contains_key(&absolute) {
                return Ok(());
            }
            let (file, directory, max) = (
                absolute.clone(),
                recorder.captures_dir(),
                recorder.service.max_file_bytes,
            );
            let captured =
                tokio::task::spawn_blocking(move || capture_file(&file, &directory, max))
                    .await
                    .map_err(|error| error.to_string())?
                    .map_err(|error| error.to_string())?;
            if let Some(capture) = captured {
                state.lock().unwrap().captures.insert(absolute, capture);
            }
            Ok(())
        });
    }

    /// 轮次正常停止：在这一轮里记录，等记录追加完再返回（落在 turn/end 之前）。
    async fn stopping(self: &Arc<Self>, turn: u64) {
        let Some(state) = self.current() else {
            return;
        };
        if state.lock().unwrap().turn != turn {
            return;
        }
        let recorder = self.clone();
        self.enqueue(async move { recorder.record(&state).await });
        self.settled().await;
    }

    /// turn/end 之后：停止时尝试过记录、之后又没跑过工具的不再记。这一轮就此收尾。
    fn end(self: &Arc<Self>, turn: u64) {
        let state = {
            let mut current = self.current.lock().unwrap();
            match current.as_ref() {
                Some(state) if state.lock().unwrap().turn == turn => current.take(),
                _ => None,
            }
        };
        if let Some(state) = state
            && state.lock().unwrap().pending()
        {
            let recorder = self.clone();
            self.enqueue(async move { recorder.record(&state).await });
        }
    }

    fn captures_dir(&self) -> PathBuf {
        self.storage.join("captures")
    }

    /// 这一轮开始时：解析路径、找仓库、做快照。任何一步失败这一轮都不记。
    async fn baseline(&self, state: &Turn, directory: String) -> Result<(), String> {
        let result = async {
            let cwd = dunce::canonicalize(&directory)
                .map_err(|error| format!("{error}: {directory:?}"))?;
            let paths = Paths {
                directory,
                cwd: cwd.clone(),
                home: std::env::home_dir().map(|home| canonical_path(&home)),
                temporary_roots: temporary_roots(&default_temporary_candidates()),
            };
            state.lock().unwrap().paths = Some(Arc::new(paths));
            let Some(workspace) = self.locate(&cwd).await? else {
                return Ok(());
            };
            let git = self.service.git().await.ok_or("git is unavailable")?;
            let tree = snapshot_tree(git, &workspace).await?;
            state.lock().unwrap().baseline = Baseline::Snapshot { workspace, tree };
            Ok(())
        }
        .await;
        if result.is_err() {
            state.lock().unwrap().baseline = Baseline::Failed;
        }
        result
    }

    /// 工作目录所在的仓库；不在仓库里或没有 git 时为 None。
    async fn locate(&self, cwd: &Path) -> Result<Option<GitWorkspace>, String> {
        if let Some(known) = self.repositories.lock().unwrap().get(cwd) {
            return Ok(Some(known.clone()));
        }
        let Some(git) = self.service.git().await else {
            return Ok(None);
        };
        let Some(workspace) = locate_git_workspace(git, cwd, &self.storage).await? else {
            return Ok(None);
        };
        self.repositories
            .lock()
            .unwrap()
            .insert(cwd.to_path_buf(), workspace.clone());
        Ok(Some(workspace))
    }

    /// 对比这一轮开始与现在，列出改动的文件并追加记录。
    async fn record(&self, state: &Turn) -> Result<(), String> {
        let (turn, paths, baseline, captures, recorded) = {
            let mut state = state.lock().unwrap();
            let Some(paths) = state.paths.clone() else {
                return Ok(());
            };
            if matches!(state.baseline, Baseline::Failed) || state.dispatched == 0 {
                return Ok(());
            }
            state.attempted_at = Some(state.dispatched);
            (
                state.turn,
                paths,
                state.baseline.clone(),
                state.captures.clone(),
                state.recorded,
            )
        };
        let snapshot = match &baseline {
            Baseline::Snapshot { workspace, tree } => Some((
                self.service.git().await.ok_or("git is unavailable")?,
                workspace,
                tree,
            )),
            _ => None,
        };
        // 没有快照时工作目录本身就是工作区的边界
        let root = snapshot.map_or(paths.cwd.clone(), |(_, workspace, _)| {
            workspace.root.clone()
        });
        let mut listed: HashMap<PathBuf, Listed> = HashMap::new();
        if let Some((git, workspace, before)) = snapshot {
            let after = snapshot_tree(git, workspace).await?;
            for (entry, letter) in diff_trees(git, &workspace.snapshots, before, &after).await? {
                let absolute = root.join(&entry.path);
                let status = status_of(&letter);
                let old_path = entry
                    .old_path
                    .as_ref()
                    .map(|old| durable_path_of(&root.join(old), &paths.cwd));
                let before = if status == WorkspaceChangeStatus::Added {
                    WorkspaceContentSource::Absent
                } else {
                    WorkspaceContentSource::Snapshot {
                        tree: before.clone(),
                        path: entry.old_path.clone().unwrap_or_else(|| entry.path.clone()),
                    }
                };
                let after = if status == WorkspaceChangeStatus::Deleted {
                    WorkspaceContentSource::Absent
                } else {
                    WorkspaceContentSource::Snapshot {
                        tree: after.clone(),
                        path: entry.path.clone(),
                    }
                };
                let file = changed_file(
                    &paths,
                    &root,
                    &absolute,
                    Listing {
                        status,
                        old_path,
                        added: entry.added,
                        deleted: entry.deleted,
                        binary: entry.binary,
                        oversized: false,
                        before,
                        after,
                    },
                );
                listed.insert(absolute, file);
            }
        }
        // 快照覆盖不到的、文件工具改过的路径，用副本对比
        let captured: Vec<PathBuf> = captures
            .keys()
            .filter(|absolute| !listed.contains_key(*absolute))
            .cloned()
            .collect();
        let work_tree_path =
            |absolute: &Path| to_posix(absolute.strip_prefix(&root).unwrap_or(absolute));
        let mut in_workspace: Vec<&PathBuf> = captured
            .iter()
            .filter(|absolute| is_inside(&root, absolute))
            .collect();
        let uncovered_in_workspace: HashSet<String> = match snapshot {
            None => in_workspace
                .iter()
                .map(|absolute| work_tree_path(absolute))
                .collect(),
            Some((git, workspace, _)) => {
                if !in_workspace.is_empty() {
                    // 嵌套仓库与子模块是 gitlink：里面的内容不进摘要
                    let gitlinks = gitlink_paths(git, workspace).await?;
                    in_workspace.retain(|absolute| {
                        !gitlinks
                            .iter()
                            .any(|link| is_inside(&root.join(link), absolute))
                    });
                }
                // 快照覆盖工作区里除被忽略以外的全部文件
                let relative: Vec<String> = in_workspace
                    .iter()
                    .map(|absolute| work_tree_path(absolute))
                    .collect();
                ignored_paths(git, workspace, &relative).await?
            }
        };
        for absolute in &captured {
            // 工作区外临时目录下的草稿不算
            let uncovered = if is_inside(&root, absolute) {
                uncovered_in_workspace.contains(&work_tree_path(absolute))
            } else {
                !is_temporary_path(absolute, &paths.temporary_roots)
            };
            if !uncovered {
                continue;
            }
            let before = captures[absolute].clone();
            let (file, directory, max) = (
                absolute.clone(),
                self.captures_dir(),
                self.service.max_file_bytes,
            );
            let after = tokio::task::spawn_blocking(move || capture_file(&file, &directory, max))
                .await
                .map_err(|error| error.to_string())?
                .map_err(|error| error.to_string())?;
            let Some(after) = after else {
                continue;
            };
            if same_capture(&before, &after) {
                continue;
            }
            let file = self
                .compared(&paths, &root, absolute, before, after)
                .await?;
            listed.insert(absolute.clone(), file);
        }
        let mut sorted: Vec<Listed> = listed.into_values().collect();
        sorted.sort_by(|a, b| a.display.encode_utf16().cmp(b.display.encode_utf16()));
        // 这一轮之前追加过记录时，空的结果也要追加，取代那一条
        if sorted.is_empty() && !recorded {
            return Ok(());
        }
        let mut record = Map::new();
        record.insert("turn".into(), turn.into());
        record.insert("cwd".into(), paths.directory.clone().into());
        if snapshot.is_some() {
            record.insert(
                "repositoryPrefix".into(),
                repository_prefix(&root, &paths.cwd).into(),
            );
        }
        let total = sorted.len();
        let (added, deleted) = sorted.iter().fold((0, 0), |(added, deleted), file| {
            (added + file.added, deleted + file.deleted)
        });
        record.insert(
            "files".into(),
            sorted
                .into_iter()
                .take(self.service.max_files)
                .map(|file| file.value)
                .collect::<Vec<_>>()
                .into(),
        );
        record.insert("total".into(), total.into());
        record.insert("added".into(), added.into());
        record.insert("deleted".into(), deleted.into());
        let mut store = Map::new();
        store.insert("session".into(), self.session_id.clone().into());
        if let Some((_, workspace, _)) = snapshot {
            store.insert("objects".into(), workspace.snapshots.objects.clone().into());
        }
        record.insert("store".into(), store.into());
        self.engine
            .append_plugin_record(&self.session_id, WORKSPACE_CHANGES_RECORD, record.into())
            .map_err(|error| format!("{error:#}"))?;
        state.lock().unwrap().recorded = true;
        Ok(())
    }

    /// 一对副本的列表项：超限的一侧与二进制的一侧不计行数，两侧都是文本时按行比较。
    async fn compared(
        &self,
        paths: &Paths,
        root: &Path,
        absolute: &Path,
        before: Capture,
        after: Capture,
    ) -> Result<Listed, String> {
        let status = match (&before, &after) {
            (Capture::Absent, _) => WorkspaceChangeStatus::Added,
            (_, Capture::Absent) => WorkspaceChangeStatus::Deleted,
            _ => WorkspaceChangeStatus::Modified,
        };
        let mut listing = Listing {
            status,
            old_path: None,
            added: 0,
            deleted: 0,
            binary: false,
            oversized: false,
            before: capture_source(&before),
            after: capture_source(&after),
        };
        let binary = |side: &Capture| matches!(side, Capture::File { binary: true, .. });
        if matches!(before, Capture::Oversized) || matches!(after, Capture::Oversized) {
            listing.oversized = true;
        } else if binary(&before) || binary(&after) {
            listing.binary = true;
        } else {
            let (before, after) = (text_of(&before).await?, text_of(&after).await?);
            let comparison = compare_text(
                before.as_deref(),
                after.as_deref(),
                self.service.diff_timeout,
            );
            listing.added = comparison.added as u64;
            listing.deleted = comparison.deleted as u64;
        }
        Ok(changed_file(paths, root, absolute, listing))
    }
}

/// 副本的内容；不存在的一侧为 None。
async fn text_of(side: &Capture) -> Result<Option<String>, String> {
    match side {
        Capture::File { file, .. } => tokio::fs::read(file)
            .await
            .map(|bytes| Some(String::from_utf8_lossy(&bytes).into_owned()))
            .map_err(|error| error.to_string()),
        _ => Ok(None),
    }
}

/// 副本在记录里的位置：只写按内容命名的文件名，读取时到记录所属会话的存储里找。
fn capture_source(capture: &Capture) -> WorkspaceContentSource {
    match capture {
        Capture::Absent => WorkspaceContentSource::Absent,
        Capture::Oversized => WorkspaceContentSource::Oversized,
        Capture::File { file, binary } => WorkspaceContentSource::Capture {
            id: file
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default(),
            binary: *binary,
        },
    }
}

/// git 的状态字母对应的变化类型；类型变化（T）按修改算。
fn status_of(letter: &str) -> WorkspaceChangeStatus {
    match letter {
        "A" => WorkspaceChangeStatus::Added,
        "D" => WorkspaceChangeStatus::Deleted,
        "R" => WorkspaceChangeStatus::Renamed,
        _ => WorkspaceChangeStatus::Modified,
    }
}

/// 工作目录相对仓库根的路径，斜杠分隔、以 `/` 结尾；就是仓库根时为空串（同 `git rev-parse --show-prefix`）。
fn repository_prefix(root: &Path, cwd: &Path) -> String {
    let prefix = to_posix(cwd.strip_prefix(root).unwrap_or(Path::new("")));
    if prefix.is_empty() {
        prefix
    } else {
        format!("{prefix}/")
    }
}

struct Listing {
    status: WorkspaceChangeStatus,
    old_path: Option<String>,
    added: u64,
    deleted: u64,
    binary: bool,
    oversized: bool,
    before: WorkspaceContentSource,
    after: WorkspaceContentSource,
}

/// 记录里的一个文件，连同排序用的显示路径与行数。
struct Listed {
    display: String,
    added: u64,
    deleted: u64,
    value: Value,
}

fn changed_file(paths: &Paths, root: &Path, absolute: &Path, listing: Listing) -> Listed {
    let display = display_path_of(absolute, &paths.cwd, root, paths.home.as_deref());
    let file = WorkspaceChangedFile {
        path: durable_path_of(absolute, &paths.cwd),
        display: display.clone(),
        status: listing.status,
        old_path: listing.old_path,
        added: listing.added,
        deleted: listing.deleted,
        binary: listing.binary,
        oversized: listing.oversized,
        before: listing.before,
        after: listing.after,
    };
    Listed {
        display,
        added: listing.added,
        deleted: listing.deleted,
        value: json!(file),
    }
}
