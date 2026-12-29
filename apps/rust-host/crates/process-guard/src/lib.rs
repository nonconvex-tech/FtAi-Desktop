//! 跟着桌面端走的宿主起的进程树的登记与清理。命令、内置终端、登录环境探测与插件的子进程各自成组，宿主崩溃或被强行结束时不会
//! 随之退出，成为没人管的孤儿。这里保证它们最终都被结束：
//!
//! - **macOS、Linux**：每组在登记目录里有一个文件（文件名是组长的 pid，也就是组号），[`track`] 时写下，整组都退出后删掉。宿主
//!   自己那一组（MCP 服务器、插件进程等没有另外成组的都在里面）在 [`install`] 时登记。宿主正常退出时由它自己收尾
//!   （[`finish`]），不正常退出之后由桌面端运行 `--reap`、或由下一个认领数据目录的宿主按文件收尾（[`reap`]）；
//! - **Windows**：登记的进程放进宿主持有的作业对象，宿主一结束，系统就结束整个作业。没有文件，[`reap`] 什么也不做。
//!
//! 按编号发信号，要先确认那还是我们的组（`unix.rs` 的 `ours`），分不清时不动它：留下一个孤儿比结束用户的程序好。
//!
//! 没有 [`install`] 时登记什么也不做：命令行安装的后台服务沿用原来的行为，它退出之后，用户让模型留在后台的程序照常运行。

use std::path::{Path, PathBuf};
use std::time::Duration;

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
use unix as platform;
#[cfg(windows)]
use windows as platform;

/// 宿主隔多久调一次 [`sweep`]。
pub const SWEEP_EVERY: Duration = Duration::from_secs(30);

/// 一次登记涵盖哪些进程。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    /// 以这个 pid 为组长的进程组。
    Group,
    /// 以这个 pid 为首进程的会话：终端里的每个后台作业各成一组，按组找不全。Windows 上两种没有分别。
    Session,
}

/// 登记目录，在宿主的数据目录下。
pub fn dir(data_home: &Path) -> PathBuf {
    data_home.join("daemon").join("processes")
}

/// 在跑的进程的身份：启动时刻，pid 被别的进程复用之后就不同。进程不在了、读不到时为 None。
pub fn identity(pid: u32) -> Option<String> {
    platform::identity(pid)
}

/// 从现在起登记本进程起的进程树。只在持有数据目录锁的宿主里调用一次；要先 [`reap`] 掉上一个留下的，本进程也要已经自成一组。
pub fn install(dir: &Path) -> anyhow::Result<()> {
    platform::install(dir)
}

/// 登记刚起的进程树。丢掉返回值表示直接子进程已经退出（或调用方不再管它）：整组都退出了就除名，还有进程时留着，等收尾。
pub fn track(pid: u32, scope: Scope) -> Tracked {
    platform::track(pid, scope);
    Tracked { pid }
}

/// 登记没有另外成组的子进程。macOS 与 Linux 上它在宿主自己那一组里，不用做什么。
pub fn adopt(pid: u32) {
    platform::adopt(pid);
}

pub struct Tracked {
    pid: u32,
}

impl Tracked {
    /// 立即强行结束整棵树：负责它的一方已经不在了，没人会再来收尾。
    pub fn kill(self) {
        platform::kill(self.pid);
    }
}

impl Drop for Tracked {
    fn drop(&mut self) {
        platform::release(self.pid);
    }
}

/// 给已经空了的组除名，并记下宿主此刻还在。宿主每隔 [`SWEEP_EVERY`] 调一次。
pub fn sweep() {
    platform::sweep();
}

/// 宿主正常退出的最后一步：结束登记着的全部进程树，本进程除外。先请它们退出，两秒后还在的强行结束。
pub fn finish() {
    platform::finish();
}

/// 结束登记目录里剩下的全部进程树，做法同 [`finish`]，返回结束了几组。调用方要持有数据目录的锁：别的宿主正在用的登记不能动。
pub fn reap(dir: &Path) -> usize {
    platform::reap(dir)
}
