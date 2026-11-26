//! 管理页的变化推送要的监听（0.12 的 watch.ts 的作用）：用户目录、能力包目录、开关文件与管理页列过的项目目录，
//! 只认 Skill 目录的增删与直属 SKILL.md 的变化（同 0.12）。监听本身用 files 插件的 `watch_paths`：路径不存在时监听最近的
//! 上级，出现后挂到它本身，200ms 内的变化合并为一批。
//!
//! 与 0.12 不同，模型那边（Skill 目录、`skill` 工具、`/<name>`）每次都重新扫，不靠监听失效缓存，所以这里只管推送：
//! 监听随变化推送的流开、随流关（管理页不看时一个监听都不开）；模型用 write / edit 改了 SKILL.md 时
//! 0.12 要立刻失效（`fs/observed`），这里也不需要。

use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use ftai_plugin_files::types::{WatchFrame, WatchTarget};
use ftai_plugin_files::watch::watch_paths;
use futures::{Stream, StreamExt};
use tokio::sync::{mpsc, watch};

use crate::parse::SKILL_DOCUMENT;

const DEBOUNCE: Duration = Duration::from_millis(200);

/// 要监听的：Skill 目录（递归，按相关性过滤）与开关文件。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Targets {
    pub roots: Vec<PathBuf>,
    pub state_path: PathBuf,
}

/// 一处变化与 Skill 有没有关系：目录本身的出现与消失、其下 Skill 目录的增删、直属 SKILL.md 的变化；隐藏条目不算。
fn relevant(targets: &Targets, path: &Path) -> bool {
    if path == targets.state_path {
        return true;
    }
    targets.roots.iter().any(|root| {
        let Ok(relative) = path.strip_prefix(root) else {
            return false;
        };
        let parts: Vec<_> = relative.components().collect();
        match parts.as_slice() {
            [] => true,
            [entry, rest @ ..] => {
                !entry.as_os_str().to_string_lossy().starts_with('.')
                    && (rest.is_empty()
                        || (rest.len() == 1 && rest[0].as_os_str() == SKILL_DOCUMENT))
            }
        }
    })
}

/// 有关的磁盘变化：每批推一个 `()`。丢掉流时监听随之释放。
pub struct DiskChanges {
    receiver: mpsc::Receiver<()>,
    driver: tokio::task::JoinHandle<()>,
}

impl Drop for DiskChanges {
    fn drop(&mut self) {
        self.driver.abort();
    }
}

impl Stream for DiskChanges {
    type Item = ();

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<()>> {
        self.receiver.poll_recv(cx)
    }
}

/// 按最新的目标监听，目标变了（管理页列了新的工作目录、能力包变了）就换一份；插件停用（目标的发送端没了）时结束。
pub fn disk_changes(targets: watch::Receiver<Targets>) -> DiskChanges {
    // 容量 1：还没被取走的那一次已经代表「有变化」
    let (sender, receiver) = mpsc::channel(1);
    DiskChanges {
        receiver,
        driver: tokio::spawn(supervise(targets, sender)),
    }
}

async fn supervise(mut targets: watch::Receiver<Targets>, changes: mpsc::Sender<()>) {
    loop {
        let current = targets.borrow_and_update().clone();
        let paths: Vec<WatchTarget> = current
            .roots
            .iter()
            .map(|root| WatchTarget {
                path: root.to_string_lossy().into_owned(),
                recursive: true,
            })
            .chain([WatchTarget {
                path: current.state_path.to_string_lossy().into_owned(),
                recursive: false,
            }])
            .collect();
        let changes = changes.clone();
        let watching = async move {
            let Ok((mut frames, task)) = watch_paths(&paths, DEBOUNCE) else {
                // 路径都是绝对路径，走不到这里；真走到了就等下一次目标变化
                return std::future::pending().await;
            };
            // 流随 consume 一起丢掉，监听任务随之结束
            let consume = async move {
                while let Some(frame) = frames.next().await {
                    let WatchFrame::Changed { paths } = frame else {
                        continue;
                    };
                    if paths.iter().any(|path| relevant(&current, Path::new(path)))
                        && let Err(mpsc::error::TrySendError::Closed(())) = changes.try_send(())
                    {
                        return;
                    }
                }
            };
            tokio::join!(task, consume);
        };
        tokio::select! {
            changed = targets.changed() => {
                if changed.is_err() {
                    return;
                }
            }
            () = watching => return,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_skill_directories_their_skill_md_and_the_switches_count() {
        let targets = Targets {
            roots: vec![PathBuf::from("/home/.ftai/skills")],
            state_path: PathBuf::from("/data/skills.json"),
        };
        let relevant = |path: &str| relevant(&targets, Path::new(path));
        assert!(relevant("/home/.ftai/skills"));
        assert!(relevant("/home/.ftai/skills/demo"));
        assert!(relevant("/home/.ftai/skills/demo/SKILL.md"));
        assert!(relevant("/data/skills.json"));
        assert!(!relevant("/home/.ftai/skills/demo/references/notes.md"));
        assert!(!relevant("/home/.ftai/skills/demo/notes.md"));
        assert!(!relevant("/home/.ftai/skills/.system"));
        assert!(!relevant("/home/.ftai/skills/.install-1/SKILL.md"));
        assert!(!relevant("/home/.ftai/other"));
        assert!(!relevant("/data/mcp.json"));
    }
}
