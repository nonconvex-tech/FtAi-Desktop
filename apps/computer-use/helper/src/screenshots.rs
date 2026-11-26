//! 截图文件：写进私有目录，每个窗口只留最近几张，启动与退出时清空。与平台无关。
//!
//! 为什么落文件而不内联：多步任务里内联的图片会累积到上游的请求体积上限。

use std::collections::{HashMap, VecDeque};
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Write};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

/// 每个窗口保留几张。
const KEEP_PER_WINDOW: usize = 5;

pub struct ScreenshotStore {
    dir: PathBuf,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    /// 下一张的序号，整个进程递增，不按窗口分开。
    next_seq: u64,
    /// 窗口号 → 这个窗口现存的文件，旧的在前。新旧只看写入顺序：修改时间能被改，
    /// 按文件名比又会把第 10 张排到第 9 张前面。
    kept: HashMap<u32, VecDeque<PathBuf>>,
}

impl ScreenshotStore {
    pub fn new(dir: PathBuf) -> Self {
        ScreenshotStore {
            dir,
            state: Mutex::new(State::default()),
        }
    }

    /// 写一张截图，返回写好的文件路径。这个窗口超过保留张数时删掉它最旧的一张。
    pub fn save(&self, window_id: u32, jpeg: &[u8]) -> io::Result<String> {
        let mut state = self.lock();
        // 每张都确认一次目录：macOS 会定期清临时目录里久没人碰的东西，运行中目录可能没了。
        ensure_private_dir(&self.dir)?;

        let seq = state.next_seq;
        state.next_seq += 1;
        let path = self.dir.join(format!("window-{window_id}-{seq}.jpg"));
        write_private_file(&path, jpeg)?;

        // 先写新的再删旧的：返回的路径在返回时一定存在。
        let kept = state.kept.entry(window_id).or_default();
        kept.push_back(path.clone());
        if kept.len() > KEEP_PER_WINDOW
            && let Some(oldest) = kept.pop_front()
        {
            remove_if_present(&oldest);
        }
        // 真实目录来自 `user_temp_dir`，已核对是 UTF-8，这里不会真的有损。
        Ok(path.to_string_lossy().into_owned())
    }

    /// 清空目录。启动时清上次崩溃的残留，退出时不留下截图。清不掉只记日志：
    /// 这不该挡住启动，也不该让退出变成失败。
    pub fn clear(&self) {
        let mut state = self.lock();
        state.kept.clear();
        if let Err(e) = fs::remove_dir_all(&self.dir)
            && e.kind() != io::ErrorKind::NotFound
        {
            log::warn!("failed to clear screenshots: {e}");
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        // 前一个请求 panic 毒化了锁时照常接着用：最坏是少删几张旧图。
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// 建好目录，并确认只给本用户访问。
fn ensure_private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(dir)?;
    // 目录本来就在时（比如上次没清掉）上面的权限不生效，这里收回。
    #[cfg(unix)]
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

/// 新建文件写入，只给本用户读写。写到一半失败（磁盘满）不留半张图。
fn write_private_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(path)?;
    file.write_all(bytes).inspect_err(|_| {
        let _ = fs::remove_file(path);
    })
}

/// 文件已经没了不算错（见 `save` 里目录被清掉的情况）。
fn remove_if_present(path: &Path) {
    if let Err(e) = fs::remove_file(path)
        && e.kind() != io::ErrorKind::NotFound
    {
        log::warn!("failed to remove old screenshot: {e}");
    }
}
