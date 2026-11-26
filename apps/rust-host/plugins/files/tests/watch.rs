//! 监听（由 0.12 的 `packages/plugins/files/tests/watch.test.ts` 翻译，其用例出自旧版 Rust 的 file-watcher）：
//! 非递归忽略孙级、文件只报自己、不存在的路径出现后报它、合并一批、丢掉流后不再推送。用真实的系统监听，合并时长缩短。
//!
//! 系统监听生效与投递都有延迟（macOS 的 FSEvents 还会补发开始前片刻的变化），机器繁忙时更慢，所以断言不靠「改一次、等一段
//! 时间」：反复做同一改动直到目标路径被报出（`poke_until`），再检查同一过程里报出的全部路径。等待以 [`PATIENCE`] 为限。

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use ftai_plugin_files::entries::real_path;
use ftai_plugin_files::types::{WatchFrame, WatchTarget};
use ftai_plugin_files::watch::watch_paths;
use futures::StreamExt;
use futures::stream::BoxStream;

const DEBOUNCE: Duration = Duration::from_millis(50);

/// 等一处变化被报出的上限。空闲时不到一秒；fseventsd 积压时（并行构建多个工作树）实测投递能晚到三十多秒。
const PATIENCE: Duration = Duration::from_secs(60);

fn temp_dir() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let real = real_path(dir.path()).unwrap();
    (dir, real)
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn append(path: &Path, content: &str) {
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .unwrap()
        .write_all(content.as_bytes())
        .unwrap();
}

struct Watch {
    frames: BoxStream<'static, WatchFrame>,
    task: tokio::task::JoinHandle<()>,
}

impl Watch {
    async fn open(targets: Vec<WatchTarget>) -> Watch {
        let (mut frames, task) = watch_paths(&targets, DEBOUNCE).unwrap();
        let task = tokio::spawn(task);
        assert_eq!(frames.next().await, Some(WatchFrame::Ready));
        Watch { frames, task }
    }

    /// 下一批变化；超时为 None。
    async fn next(&mut self, timeout: Duration) -> Option<Vec<String>> {
        match tokio::time::timeout(timeout, self.frames.next()).await {
            Ok(Some(WatchFrame::Changed { paths })) => Some(paths),
            _ => None,
        }
    }

    /// 反复执行 `poke` 直到 `path` 被报出，再多收一批，返回期间报出的全部路径。
    async fn poke_until(&mut self, path: &Path, poke: impl Fn()) -> Vec<String> {
        let target = text(path);
        let mut seen = Vec::new();
        let deadline = tokio::time::Instant::now() + PATIENCE;
        while tokio::time::Instant::now() < deadline {
            poke();
            let Some(paths) = self.next(Duration::from_millis(400)).await else {
                continue;
            };
            let found = paths.contains(&target);
            seen.extend(paths);
            if found {
                seen.extend(
                    self.next(Duration::from_millis(300))
                        .await
                        .unwrap_or_default(),
                );
                return seen;
            }
        }
        panic!("no change reported for {target}; saw {seen:?}");
    }
}

fn target(path: &Path, recursive: bool) -> WatchTarget {
    WatchTarget {
        path: text(path),
        recursive,
    }
}

#[tokio::test]
async fn recursive_watches_report_changes_in_the_subtree_in_the_requested_namespace() {
    let (_guard, dir) = temp_dir();
    std::fs::create_dir_all(dir.join("a").join("b")).unwrap();
    let mut watch = Watch::open(vec![target(&dir, true)]).await;
    let deep = dir.join("a").join("b").join("c.txt");
    watch.poke_until(&deep, || append(&deep, "x")).await;
}

#[tokio::test]
async fn non_recursive_watches_report_only_direct_children() {
    let (_guard, dir) = temp_dir();
    std::fs::create_dir(dir.join("sub")).unwrap();
    let mut watch = Watch::open(vec![target(&dir, false)]).await;
    let deep = dir.join("sub").join("deep.txt");
    let top = dir.join("top.txt");
    let seen = watch
        .poke_until(&top, || {
            append(&deep, "x");
            append(&top, "x");
        })
        .await;
    assert!(!seen.contains(&text(&deep)), "{seen:?}");
}

#[tokio::test]
async fn watching_a_file_ignores_its_siblings() {
    let (_guard, dir) = temp_dir();
    let file = dir.join("local-changes.json");
    std::fs::write(&file, "{}").unwrap();
    let mut watch = Watch::open(vec![target(&file, false)]).await;
    let seen = watch
        .poke_until(&file, || {
            append(&dir.join("other.lock"), "x");
            append(&file, " ");
        })
        .await;
    assert!(seen.iter().all(|path| *path == text(&file)), "{seen:?}");
}

#[tokio::test]
async fn a_missing_file_is_reported_when_created_and_then_watched_itself() {
    let (_guard, dir) = temp_dir();
    let file = dir.join("later").join("state.json");
    let mut watch = Watch::open(vec![target(&file, false)]).await;
    // 通向目标的上级目录出现时也报目标。每次都删掉再建：只建一次的话，刚挂上监听时那唯一一次变化可能收不到
    let later = dir.join("later");
    watch
        .poke_until(&file, || {
            let _ = std::fs::remove_dir(&later);
            std::fs::create_dir(&later).unwrap();
        })
        .await;
    // 监听随后移到 later/，文件创建与之后的修改都报它
    watch.poke_until(&file, || append(&file, " ")).await;
}

#[tokio::test]
async fn changes_within_one_batch_are_merged_and_deduplicated() {
    let (_guard, dir) = temp_dir();
    let mut watch = Watch::open(vec![target(&dir, false)]).await;
    let (a, b) = (text(&dir.join("a.txt")), text(&dir.join("b.txt")));
    let mut batch: Vec<String> = Vec::new();
    let deadline = tokio::time::Instant::now() + PATIENCE;
    while tokio::time::Instant::now() < deadline {
        if batch.contains(&a) && batch.contains(&b) {
            break;
        }
        append(&dir.join("a.txt"), "1");
        append(&dir.join("b.txt"), "1");
        append(&dir.join("a.txt"), "2");
        batch = watch
            .next(Duration::from_millis(400))
            .await
            .unwrap_or_default();
    }
    assert!(batch.contains(&a) && batch.contains(&b), "{batch:?}");
    let mut unique = batch.clone();
    unique.dedup();
    assert_eq!(unique.len(), batch.len());
}

#[tokio::test]
async fn dropping_the_stream_ends_the_watch() {
    let (_guard, dir) = temp_dir();
    let watch = Watch::open(vec![target(&dir, false)]).await;
    drop(watch.frames);
    tokio::time::timeout(Duration::from_secs(5), watch.task)
        .await
        .expect("the watch task ends")
        .unwrap();
}

#[test]
fn relative_paths_are_errors() {
    let error = watch_paths(
        &[WatchTarget {
            path: "relative".into(),
            recursive: false,
        }],
        DEBOUNCE,
    )
    .err()
    .unwrap();
    assert_eq!(error.code, "ftai-files/invalid-path");
}
