//! 宿主何时退出，以及怎样把启动结果告诉拉起它的一方。两种宿主：
//!
//! - **桌面端起的**（`--managed`）：主进程的直接子进程，跟着它启动、退出，之间走 [`crate::broker`]；
//! - **后台服务**（`--serve`，命令行 `ftai` 起的）：与拉起它的进程无关，常驻到有人请它退出（`POST /stop`、`POST /shutdown`，
//!   server.rs）或可执行文件被换掉（daemon.rs）。拉起它的可执行文件在 stdout 上写一行 [`HostEvent`] 就退出。
//!
//! 连上在跑的宿主、与它说话都走宿主协议（server.rs），两种宿主一样。

use std::io::Write;
use std::time::Duration;

use parking_lot::Mutex;
use serde::Serialize;
use tokio::sync::watch;

use crate::broker;

/// 拉起后台服务的可执行文件（daemon.rs）写在 stdout 上的那一行。
#[derive(Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum HostEvent<'a> {
    /// 宿主协议在 `url` 上（带鉴权参数）。`pid` 是宿主的进程，不是写这条消息的进程。
    Ready { url: &'a str, pid: u32 },
    /// 另一份安装起的宿主在用这个数据目录，它有效，没动它（daemon.rs）：`executable` 是起它的可执行文件，`version` 是它的
    /// 安装说明里的版本。客户端要改用这一份安装时带 `--takeover` 再拉起。
    Occupied {
        pid: u32,
        executable: &'a str,
        version: Option<&'a str>,
    },
    /// `--find` 时没有宿主在跑（daemon.rs 的 `find`）。
    NotRunning,
    /// 启动失败。
    Fatal {
        message: &'a str,
        diagnostic: &'a str,
    },
}

/// 写一条消息到 stdout。拉起宿主的进程已经不在时写不进去，丢掉。
pub fn send(event: &HostEvent<'_>) {
    let mut line = serde_json::to_string(event).expect("host event serializes");
    line.push('\n');
    let mut stdout = std::io::stdout().lock();
    let _ = stdout
        .write_all(line.as_bytes())
        .and_then(|()| stdout.flush());
}

#[derive(Default)]
struct State {
    /// 要退出了：之前最多等在跑的轮次多久。
    exit: Option<Duration>,
    /// 在收尾：分级不再变（[`Lifecycle::attending`]）。
    closing: bool,
}

/// 宿主何时退出。
pub struct Lifecycle {
    state: Mutex<State>,
    /// 状态每变一次发一次，等待者据此重新看。
    changes: watch::Sender<()>,
    /// 桌面端起的宿主：主进程在它就在。
    managed: bool,
}

impl Lifecycle {
    pub fn new(managed: bool) -> Lifecycle {
        Lifecycle {
            state: Mutex::default(),
            changes: watch::Sender::new(()),
            managed,
        }
    }

    pub fn managed(&self) -> bool {
        self.managed
    }

    /// 宿主退出，之前最多等在跑的轮次 `wait`。已经在退出时只会缩短：后来的一方更急就照它的，不会反过来延长。
    pub fn exit(&self, reason: &'static str, wait: Duration) {
        {
            let mut state = self.state.lock();
            if state.exit.is_some_and(|known| known <= wait) {
                return;
            }
            tracing::info!(?wait, "host exits: {reason}");
            state.exit = Some(wait);
        }
        self.changes.send_replace(());
    }

    /// 有人请宿主停：后台服务自己退出；桌面端起的跟着应用，请主进程退出整个应用。
    pub fn request_stop(&self) {
        if self.managed {
            broker::emit(&broker::Event::StopRequested { restart: false });
        } else {
            self.exit("asked to stop", crate::daemon::TURN_WAIT);
        }
    }

    /// 等到宿主要退出，返回之前最多等在跑的轮次多久。
    pub async fn exiting(&self) -> Duration {
        self.until(|state| state.exit).await
    }

    /// 等到有人催：要求比 `wait` 更快地退出。
    pub async fn hurried(&self, wait: Duration) -> Duration {
        self.until(|state| state.exit.filter(|now| *now < wait))
            .await
    }

    async fn until<T>(&self, ready: impl Fn(&State) -> Option<T>) -> T {
        let mut changes = self.changes.subscribe();
        loop {
            if let Some(value) = ready(&self.state.lock()) {
                return value;
            }
            // 发送端就在 self 里，等待期间不会没有
            let _ = changes.changed().await;
        }
    }

    /// 开始收尾：在跑的轮次要取消了。分级停在此刻的样子，否则等着的提问、审批会抢在取消之前按没有界面答掉，这一轮记成别的结局。
    pub fn close(&self) {
        self.state.lock().closing = true;
        self.changes.send_replace(());
    }

    /// 桌面端在不在，分级据此判断有没有人照看（tier.rs）；开始收尾后为 None，分级不再跟着变。
    pub fn attending(&self) -> Option<bool> {
        (!self.state.lock().closing).then_some(self.managed)
    }

    /// 要退出或开始收尾时各通知一次。
    pub fn changes(&self) -> watch::Receiver<()> {
        self.changes.subscribe()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECOND: Duration = Duration::from_secs(1);

    /// 等在跑的轮次期间可以催，不会被后来的一方拖长。
    #[tokio::test]
    async fn an_exit_can_be_hurried_but_not_delayed() {
        let lifecycle = Lifecycle::new(false);
        lifecycle.exit("stop", 60 * SECOND);
        assert_eq!(lifecycle.exiting().await, 60 * SECOND);
        lifecycle.exit("stop", 90 * SECOND);
        assert_eq!(lifecycle.exiting().await, 60 * SECOND);
        lifecycle.exit("abort", Duration::ZERO);
        assert_eq!(lifecycle.hurried(60 * SECOND).await, Duration::ZERO);
    }

    #[test]
    fn the_tier_freezes_once_the_host_is_closing() {
        let managed = Lifecycle::new(true);
        assert_eq!(managed.attending(), Some(true));
        managed.close();
        assert_eq!(managed.attending(), None);
        assert_eq!(Lifecycle::new(false).attending(), Some(false));
    }
}
