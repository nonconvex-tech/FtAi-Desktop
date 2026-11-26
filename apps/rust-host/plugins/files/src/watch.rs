//! 监听一组路径的变化，行为同 0.12 的 `watch.ts`（对齐旧版 app-server 的 `fs/watch`）：
//!
//! - 目录默认只报直接子项，`recursive` 时报整棵子树；文件只报它自己（监听所在目录、按名字过滤）；
//! - 路径不存在时监听最近的已存在上级目录，目标出现后改为监听它本身；
//! - 第一处变化起 200ms 内的变化合并为一批，路径去重；
//! - 报出的路径在请求路径的命名空间里：macOS 的 FSEvents 报的是规范路径（`/private/var/...`），换回请求时的写法。
//!
//! 取消监听就是丢掉流：界面断开、宿主重启时随连接一起释放，不需要旧版的 watchId 与 `fs/unwatch`。

use std::collections::BTreeSet;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use ftai_remote::RemoteError;
use futures::StreamExt;
use futures::future::BoxFuture;
use futures::stream::BoxStream;
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use tokio::sync::mpsc;
use tokio::time::Instant;

use crate::entries::absolute_path;
use crate::types::{WatchFrame, WatchTarget};

/// 合并一批变化的时长，同旧版：从这一批的第一处变化开始计时，不随后续变化顺延。
pub const DEBOUNCE: Duration = Duration::from_millis(200);

/// 目标现在的状态：目录与文件监听它自己；不存在时监听最近的已存在上级目录（连上级都没有时不监听）。
#[derive(Debug, Clone, PartialEq, Eq)]
enum Anchor {
    Directory,
    File,
    Missing(Option<PathBuf>),
}

fn anchor_of(path: &Path) -> Anchor {
    if let Ok(info) = std::fs::metadata(path) {
        return if info.is_dir() {
            Anchor::Directory
        } else {
            Anchor::File
        };
    }
    // 跳过同名的文件：上级里有一段是文件时，目标不可能出现在它下面，继续往上找目录
    let mut ancestor = path.parent();
    while let Some(candidate) = ancestor {
        if std::fs::metadata(candidate).is_ok_and(|info| info.is_dir()) {
            return Anchor::Missing(Some(candidate.to_path_buf()));
        }
        ancestor = candidate.parent();
    }
    Anchor::Missing(None)
}

/// 监听线程报给汇总循环的消息。
enum Report {
    /// 一处变化，路径已换回请求时的写法。
    Changed(PathBuf),
    /// 第几个目标的系统监听出错（如被监听的目录被删除）：丢掉它并报一次目标，下一批变化时按新的状态重新挂上。
    Broken(usize),
}

/// 事件路径相对被监听目录的部分：先按请求时的写法比，再按规范路径比（FSEvents 报规范路径）。
fn relative_to(path: &Path, watched: &Path, canonical: &Path) -> Option<PathBuf> {
    path.strip_prefix(watched)
        .or_else(|_| path.strip_prefix(canonical))
        .ok()
        .map(Path::to_path_buf)
}

fn components(path: &Path) -> Vec<Component<'_>> {
    path.components().collect()
}

/// 一个目标的系统监听；目标被创建、删除或换了类型后由 [`TargetWatch::arm`] 换成合适的监听。
struct TargetWatch {
    index: usize,
    /// 请求的绝对路径；报出的变化都在它的命名空间里。
    path: PathBuf,
    recursive: bool,
    anchor: Option<Anchor>,
    watcher: Option<RecommendedWatcher>,
}

impl TargetWatch {
    /// 按目标现在的状态挂上监听；状态没变且监听还在时不动。系统监听挂不上（如 inotify 数量耗尽）只记日志，同旧版；
    /// 下一批变化时会再试。
    fn arm(&mut self, reports: &mpsc::UnboundedSender<Report>) {
        let anchor = anchor_of(&self.path);
        if self.watcher.is_some() && self.anchor.as_ref() == Some(&anchor) {
            return;
        }
        self.close();
        match self.open(&anchor, reports.clone()) {
            Ok(watcher) => self.watcher = watcher,
            Err(error) => {
                tracing::warn!(
                    "ftai-files: cannot watch \"{}\": {error}",
                    self.path.display()
                );
            }
        }
        self.anchor = Some(anchor);
    }

    fn open(
        &self,
        anchor: &Anchor,
        reports: mpsc::UnboundedSender<Report>,
    ) -> notify::Result<Option<RecommendedWatcher>> {
        let target = self.path.clone();
        let index = self.index;
        // 被监听的目录与它在事件里可能出现的规范写法
        let (watched, mode, accept): (
            PathBuf,
            RecursiveMode,
            Box<dyn Fn(&Path) -> Option<PathBuf> + Send>,
        ) = match anchor {
            Anchor::Directory => {
                let recursive = self.recursive;
                let base = target.clone();
                (
                    target.clone(),
                    if recursive {
                        RecursiveMode::Recursive
                    } else {
                        RecursiveMode::NonRecursive
                    },
                    Box::new(move |relative: &Path| {
                        // 目录自身的变化报目录自身；非递归时只报直接子项
                        match components(relative).len() {
                            0 => Some(base.clone()),
                            1 => Some(base.join(relative)),
                            _ if recursive => Some(base.join(relative)),
                            _ => None,
                        }
                    }),
                )
            }
            Anchor::File => {
                let name = target.file_name().map(|name| name.to_os_string());
                let parent = target.parent().map(Path::to_path_buf).unwrap_or_default();
                let report = target.clone();
                (
                    parent,
                    RecursiveMode::NonRecursive,
                    Box::new(move |relative: &Path| {
                        (relative.as_os_str() == name.as_deref().unwrap_or_default())
                            .then(|| report.clone())
                    }),
                )
            }
            Anchor::Missing(None) => return Ok(None),
            Anchor::Missing(Some(ancestor)) => {
                // 只关心通向目标的那一段：它被创建（或删除）时报目标，之后由 arm 把监听移近目标
                let next = target
                    .strip_prefix(ancestor)
                    .ok()
                    .and_then(|rest| rest.components().next())
                    .map(|first| first.as_os_str().to_os_string());
                let report = target.clone();
                (
                    ancestor.clone(),
                    RecursiveMode::NonRecursive,
                    Box::new(move |relative: &Path| {
                        (Some(relative.as_os_str()) == next.as_deref()).then(|| report.clone())
                    }),
                )
            }
        };
        let canonical = std::fs::canonicalize(&watched).unwrap_or_else(|_| watched.clone());
        let base = watched.clone();
        let mut watcher =
            notify::recommended_watcher(move |event: notify::Result<Event>| match event {
                // 系统丢了事件、只说某处要重扫（macOS 的 fseventsd 过载时会把变化合并成这种事件，路径不再是变化本身）：
                // 按路径过滤会把文件与缺失目标的唯一一次变化丢掉，所以保守地报一次目标
                Ok(event) if event.need_rescan() => {
                    let _ = reports.send(Report::Changed(target.clone()));
                }
                Ok(event) => {
                    for path in &event.paths {
                        if let Some(relative) = relative_to(path, &base, &canonical)
                            && let Some(path) = accept(&relative)
                        {
                            let _ = reports.send(Report::Changed(path));
                        }
                    }
                }
                Err(error) => {
                    tracing::warn!(
                        "ftai-files: watch of \"{}\" failed: {error}",
                        target.display()
                    );
                    let _ = reports.send(Report::Broken(index));
                }
            })?;
        watcher.watch(&watched, mode)?;
        Ok(Some(watcher))
    }

    fn close(&mut self) {
        self.watcher = None;
        self.anchor = None;
    }
}

/// 监听一组路径：全部就位后推 `ready`，之后每批变化推一次 `changed`。返回帧的流与驱动它的任务：调用方在自己的
/// 作用域上运行任务（插件停用时随之中止）；丢掉流时任务随之结束、释放全部系统监听。相同路径与方式的重复目标只监听一次。
pub fn watch_paths(
    targets: &[WatchTarget],
    debounce: Duration,
) -> Result<(BoxStream<'static, WatchFrame>, BoxFuture<'static, ()>), RemoteError> {
    let mut unique: Vec<(PathBuf, bool)> = Vec::new();
    for target in targets {
        let entry = (absolute_path(&target.path)?, target.recursive);
        if !unique.contains(&entry) {
            unique.push(entry);
        }
    }
    let (frames, receiver) = mpsc::channel::<WatchFrame>(16);
    let task = Box::pin(run(unique, debounce, frames));
    let stream = futures::stream::unfold(receiver, |mut receiver| async move {
        receiver.recv().await.map(|frame| (frame, receiver))
    })
    .boxed();
    Ok((stream, task))
}

async fn run(targets: Vec<(PathBuf, bool)>, debounce: Duration, frames: mpsc::Sender<WatchFrame>) {
    let (reports, mut incoming) = mpsc::unbounded_channel::<Report>();
    let mut watches: Vec<TargetWatch> = targets
        .into_iter()
        .enumerate()
        .map(|(index, (path, recursive))| TargetWatch {
            index,
            path,
            recursive,
            anchor: None,
            watcher: None,
        })
        .collect();
    watches = match arm_all(watches, &reports).await {
        Some(watches) => watches,
        None => return,
    };
    if frames.send(WatchFrame::Ready).await.is_err() {
        return;
    }
    // 按字符串排序，同 0.12 的 `[...pending].sort()`
    let mut pending: BTreeSet<String> = BTreeSet::new();
    let mut deadline: Option<Instant> = None;
    loop {
        let flush = async {
            match deadline {
                Some(deadline) => tokio::time::sleep_until(deadline).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            () = frames.closed() => return,
            report = incoming.recv() => {
                let Some(report) = report else { return };
                pending.insert(take(report, &mut watches));
                deadline.get_or_insert_with(|| Instant::now() + debounce);
            }
            () = flush => {
                // 先按变化后的状态重挂监听再交出这一批：期间的变化并进这一批，之后的进下一批
                watches = match arm_all(std::mem::take(&mut watches), &reports).await {
                    Some(watches) => watches,
                    None => return,
                };
                while let Ok(report) = incoming.try_recv() {
                    pending.insert(take(report, &mut watches));
                }
                deadline = None;
                if pending.is_empty() {
                    continue;
                }
                let paths = std::mem::take(&mut pending).into_iter().collect();
                if frames.send(WatchFrame::Changed { paths }).await.is_err() {
                    return;
                }
            }
        }
    }
}

/// 进程里同时只有一批在挂监听。建监听的阻塞任务一旦开始就停不下来：流丢掉（插件停用、界面关掉）之后也要等它做完，
/// 才放掉挂上的监听、线程与内存。fseventsd 本来就逐个处理注册，并发挂不会更快；只放一批进去，排在后面的流丢掉时还没开始，
/// 随流一起放掉。不然 fseventsd 慢时，开了又关的流会一个个攒成在建的监听。
static ARMING: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

/// 按各目标现在的状态挂上监听（[`TargetWatch::arm`]），在阻塞线程上做：macOS 上建 FSEvents 监听要同步等 fseventsd
/// 应答、没有超时，fseventsd 忙时能卡住几秒到几十秒，不能占着异步线程。先排到 [`ARMING`] 的许可再开始。等的期间到的变化
/// 留在队列里，挂好后照常收进来。阻塞任务没能跑完（panic、运行时正在关闭）时为 None，监听随之结束。
async fn arm_all(
    mut watches: Vec<TargetWatch>,
    reports: &mpsc::UnboundedSender<Report>,
) -> Option<Vec<TargetWatch>> {
    // 只在关闭时出错，这里的许可池不会关
    let permit = ARMING.acquire().await.ok()?;
    let reports = reports.clone();
    tokio::task::spawn_blocking(move || {
        // 许可跟着阻塞任务：流在挂的期间丢掉，也等这一批挂完才还
        let _permit = permit;
        for watch in &mut watches {
            watch.arm(&reports);
        }
        watches
    })
    .await
    .ok()
}

/// 一条报告对应的路径；监听出错的目标先丢掉它的监听，报目标本身。
fn take(report: Report, watches: &mut [TargetWatch]) -> String {
    let path = match report {
        Report::Changed(path) => path,
        Report::Broken(index) => {
            watches[index].close();
            watches[index].path.clone()
        }
    };
    path.to_string_lossy().into_owned()
}
