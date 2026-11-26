//! 宿主与客户端（桌面端主进程，测试里以 `--standalone` 拉起宿主的进程）之间的生命周期。宿主不依赖客户端：日志、Sentry、钥匙串与环境都由
//! 宿主自己办，剩下的只有这些：
//!
//! - stdout：只写 `ready`（宿主协议的地址，带令牌；宿主的 pid）与 `fatal`（启动失败）两条，每行一条 JSON。客户端拉起宿主可执行
//!   文件后据此连上或报错；本可执行文件起的宿主已经在跑时，`ready` 给的是它；另一份安装起的宿主占着数据目录时是
//!   `occupied`（daemon.rs）。
//! - 生命周期通道：宿主协议同一端口上的 `/lifecycle?token=<令牌>`，WebSocket 上每帧一条 JSON（server.rs）。客户端就绪后连上它，
//!   一直连着，表示自己在运行：
//!   - 客户端 → 宿主：`shutdown` 请宿主退出；`legacy-user-token` 应答取旧登录令牌；
//!   - 宿主 → 客户端：`legacy-user-token-request`（数据导入时取旧正式版的登录令牌，名字与形状沿用 0.12 宿主协议）。
//!
//! 宿主是后台服务（daemon.rs），通道全部断开、客户端都退出了也照常运行，只在收到 `shutdown`（或 `POST /shutdown`，server.rs）
//! 时退出；连着的通道数决定宿主的分级（tier.rs）。以 `--standalone` 起的宿主
//! 跟着拉起它的进程：stdin 结束（那个进程不在了）或连上过的通道全部断开时退出，不留没人找得到的进程。
//!
//! 主进程侧在 `apps/electron/main/host/rust-host-connection.ts`。

use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot, watch};

/// 宿主 → 拉起它的进程，写在 stdout。
#[derive(Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum HostEvent<'a> {
    /// 宿主协议已在 `url` 上就绪（带鉴权参数）；生命周期通道在同一端口的 `/lifecycle`，用同一个令牌。`pid` 是宿主的进程：
    /// 已有宿主在跑时不是写这条消息的进程。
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

/// 宿主 → 生命周期通道。
#[derive(Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum Notice {
    /// 请读旧正式版保存的登录令牌（数据导入）；以同 `id` 的 legacy-user-token 应答。
    LegacyUserTokenRequest { id: u64 },
}

/// 对取旧登录令牌的应答：`token` 为 null 表示没有；`error` 是没能读出的原因。
#[derive(Debug, Default, Deserialize)]
pub struct LegacyUserTokenReply {
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

/// 生命周期通道 → 宿主。
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum Command {
    Shutdown,
    LegacyUserToken {
        id: u64,
        #[serde(flatten)]
        reply: LegacyUserTokenReply,
    },
}

/// 一条生命周期通道。
pub type ConnectionId = u64;

#[derive(Default)]
struct State {
    next_connection: ConnectionId,
    /// 连着的通道，按连上的先后；值是往这条通道发帧的发送端。
    connections: BTreeMap<ConnectionId, mpsc::UnboundedSender<String>>,
    ever_connected: bool,
    next_request: u64,
    /// 等应答的请求：发给了哪条通道，以及等应答的那一方。
    pending: HashMap<u64, (ConnectionId, oneshot::Sender<LegacyUserTokenReply>)>,
    /// 宿主要退出的原因；None 表示还在跑。
    exit: Option<&'static str>,
    /// 系统关机/注销或 SIGTERM 触发的快速退出：跳过 60s 对话等待，尽早刷出 Close 帧与日志。
    fast_exit: bool,
    /// 开始向仍连着的生命周期通道发 WS Close 1001 并断开：后台服务须等到在跑轮次结束（或快速退出跳过等待）后才置位，
    /// 避免在等用户回答提问/审批期间提前断连导致分级降为无客户端。
    closing: bool,
}

/// 生命周期通道的两端：客户端连上的通道、等它应答的请求，以及宿主何时退出。
pub struct Lifecycle {
    state: Mutex<State>,
    /// 每次连上、断开或要退出时发一次，等待者据此重新看状态。
    changes: watch::Sender<()>,
    /// `--standalone`：连上过的通道全部断开时退出。
    standalone: bool,
}

impl Lifecycle {
    pub fn new(standalone: bool) -> Lifecycle {
        Lifecycle {
            state: Mutex::default(),
            changes: watch::Sender::new(()),
            standalone,
        }
    }

    /// 宿主退出：还没应答的请求一律失败，之后的请求直接失败。只记第一次的原因。
    pub fn request_exit(&self, reason: &'static str) {
        self.request_exit_inner(reason, false);
    }

    /// 系统关机/注销或外部终止信号要求的快速退出：跳过长等待，尽快发完 WS Close 1001 并落盘退出。
    pub fn request_fast_exit(&self, reason: &'static str) {
        self.request_exit_inner(reason, true);
    }

    fn request_exit_inner(&self, reason: &'static str, fast: bool) {
        let mut state = self.state.lock().unwrap();
        let first = Self::exit(&mut state, reason);
        let upgraded = fast && !state.fast_exit;
        if upgraded {
            state.fast_exit = true;
        }
        if !first && !upgraded {
            return;
        }
        drop(state);
        self.changes.send_replace(());
    }

    /// 在锁里记下退出；已经在退出时返回 false。
    fn exit(state: &mut State, reason: &'static str) -> bool {
        if state.exit.is_some() {
            return false;
        }
        tracing::info!("host exits: {reason}");
        state.exit = Some(reason);
        state.pending.clear();
        true
    }

    /// 已记下的退出原因；仍在运行时为 None。
    pub fn exit_reason(&self) -> Option<&'static str> {
        self.state.lock().unwrap().exit
    }

    /// 是否由系统关机/注销或 SIGTERM 触发的快速退出。
    pub fn is_fast_exit(&self) -> bool {
        self.state.lock().unwrap().fast_exit
    }

    /// 连着的通道数。
    pub fn clients(&self) -> usize {
        self.state.lock().unwrap().connections.len()
    }

    /// 分级据此判断有没有客户端（tier.rs）：连着的通道数。`--standalone` 的宿主在退出时或进入通道关闭阶段后为 None，
    /// 分级不再跟着变：此时不等在跑的轮次、直接取消（runtime.rs），分级若先降下来，等着的提问、审批会抢在取消之前按没有界面答掉，
    /// 这一轮记成别的结局。后台服务退出时先等轮次跑完，期间照常跟着客户端变：客户端都走了就按没有界面处理，轮次才跑得完。
    pub fn attending(&self) -> Option<usize> {
        let state = self.state.lock().unwrap();
        if state.closing || (self.standalone && state.exit.is_some()) {
            return None;
        }
        Some(state.connections.len())
    }

    /// 连上、断开或要退出时各通知一次。
    pub fn changes(&self) -> watch::Receiver<()> {
        self.changes.subscribe()
    }

    /// 等到宿主要退出。
    pub async fn exited(&self) {
        let _ = self.wait_exit_reason().await;
    }

    /// 等到宿主要退出并返回原因。
    pub async fn wait_exit_reason(&self) -> &'static str {
        let mut changes = self.changes.subscribe();
        loop {
            if let Some(reason) = self.state.lock().unwrap().exit {
                return reason;
            }
            if changes.changed().await.is_err() {
                return "host is exiting";
            }
        }
    }

    /// 等到退出升级为快速退出（系统关机/注销或 SIGTERM），用于中途打断 `finish_before_exit` 的 60s 等待。
    pub async fn wait_fast_exit(&self) {
        let mut changes = self.changes.subscribe();
        loop {
            if self.state.lock().unwrap().fast_exit {
                return;
            }
            if changes.changed().await.is_err() {
                return;
            }
        }
    }

    /// 通知所有仍连着的生命周期通道发 WS Close 1001 并断开；同时冻结分级，避免主动断连触发无界面降级。
    pub fn close_clients(&self) {
        let mut state = self.state.lock().unwrap();
        if state.exit.is_none() {
            Self::exit(&mut state, "host is exiting");
        }
        if state.closing {
            return;
        }
        state.closing = true;
        drop(state);
        self.changes.send_replace(());
    }

    /// 等到宿主进入通道关闭阶段并返回退出原因（用于生命周期 WebSocket 主动发 Close 1001 帧）。
    pub async fn wait_close_reason(&self) -> &'static str {
        let mut changes = self.changes.subscribe();
        loop {
            {
                let state = self.state.lock().unwrap();
                if state.closing {
                    return state.exit.unwrap_or("host is exiting");
                }
            }
            if changes.changed().await.is_err() {
                return "host is exiting";
            }
        }
    }

    /// 退出前短暂等待已连接的生命周期通道把 Close 1001 帧发完并断开，不无限阻塞。
    pub async fn wait_no_clients(&self, timeout: std::time::Duration) {
        let mut changes = self.changes.subscribe();
        let _ = tokio::time::timeout(timeout, async {
            loop {
                if self.state.lock().unwrap().connections.is_empty() {
                    return;
                }
                if changes.changed().await.is_err() {
                    return;
                }
            }
        })
        .await;
    }

    /// 一条通道连上了：返回它的 id 与往它发帧的接收端。宿主已在退出时为 None。
    pub fn connect(&self) -> Option<(ConnectionId, mpsc::UnboundedReceiver<String>)> {
        let mut state = self.state.lock().unwrap();
        if state.exit.is_some() {
            return None;
        }
        let (sender, frames) = mpsc::unbounded_channel();
        state.next_connection += 1;
        let id = state.next_connection;
        state.connections.insert(id, sender);
        state.ever_connected = true;
        drop(state);
        self.changes.send_replace(());
        Some((id, frames))
    }

    /// 通道上来了一帧。
    pub fn receive(&self, connection: ConnectionId, frame: &str) {
        match serde_json::from_str::<Command>(frame) {
            Ok(Command::Shutdown) => self.request_exit("asked to shut down"),
            Ok(Command::LegacyUserToken { id, reply }) => {
                let mut state = self.state.lock().unwrap();
                match state.pending.remove(&id) {
                    Some((sent_to, waiter)) if sent_to == connection => {
                        let _ = waiter.send(reply);
                    }
                    Some(other) => {
                        // 不是发给这条通道的请求：放回去，等该答的那条
                        state.pending.insert(id, other);
                        tracing::warn!(id, "ignored a reply from another lifecycle channel");
                    }
                    None => tracing::warn!(id, "ignored a reply nobody waits for"),
                }
            }
            Err(error) => tracing::warn!("ignored an invalid lifecycle frame: {error}"),
        }
    }

    /// 通道断开：发给它的请求失败。`--standalone` 的宿主在连上过的通道全部断开时退出；后台服务照常运行，按分级暂停插件
    /// （tier.rs）。
    pub fn disconnect(&self, connection: ConnectionId) {
        let mut state = self.state.lock().unwrap();
        state.connections.remove(&connection);
        state
            .pending
            .retain(|_, (sent_to, _)| *sent_to != connection);
        // `--standalone`：最后一条断开就是退出，与去掉这条通道在同一把锁下记下。分级看到没有客户端时已经知道宿主在退出
        // （`attending`），不会在两步之间按「客户端走了」降下来
        if self.standalone && state.ever_connected && state.connections.is_empty() {
            Self::exit(&mut state, "the lifecycle channel closed");
        }
        drop(state);
        self.changes.send_replace(());
    }

    /// 请客户端读旧正式版保存的登录令牌：没有时为 None。还没有通道连上时等它连上（导入器可能先于主进程连上通道发问）；
    /// 发给最早连上的那条。不另设超时：主进程自己限时（读不出就报错）；宿主退出或那条通道断开时失败。
    pub async fn legacy_user_token(&self) -> anyhow::Result<Option<String>> {
        let mut changes = self.changes.subscribe();
        let receiver = loop {
            {
                let mut state = self.state.lock().unwrap();
                if state.exit.is_some() {
                    anyhow::bail!("the host is exiting");
                }
                if let Some((&connection, sender)) = state.connections.iter().next() {
                    let sender = sender.clone();
                    state.next_request += 1;
                    let id = state.next_request;
                    let (waiter, receiver) = oneshot::channel();
                    state.pending.insert(id, (connection, waiter));
                    let frame = serde_json::to_string(&Notice::LegacyUserTokenRequest { id })
                        .expect("notice serializes");
                    let _ = sender.send(frame);
                    break receiver;
                }
            }
            changes
                .changed()
                .await
                .map_err(|_| anyhow::anyhow!("the lifecycle is gone"))?;
        };
        let reply = receiver.await.map_err(|_| {
            anyhow::anyhow!("the lifecycle channel closed before answering a request")
        })?;
        if let Some(error) = reply.error {
            anyhow::bail!("the main process could not read the legacy login token: {error}");
        }
        Ok(reply.token)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;

    /// 取旧登录令牌这一对与 0.12 宿主的 `protocol.ts` 同名同形，主进程两边用同一段应答代码。
    #[test]
    fn legacy_user_token_messages_match_the_0_12_host_protocol() {
        assert_eq!(
            serde_json::to_value(Notice::LegacyUserTokenRequest { id: 3 }).unwrap(),
            serde_json::json!({ "type": "legacy-user-token-request", "id": 3 })
        );
        let reply = |line: &str| match serde_json::from_str::<Command>(line).unwrap() {
            Command::LegacyUserToken { id, reply } => (id, reply.token, reply.error),
            Command::Shutdown => panic!("not a legacy token reply: {line}"),
        };
        assert_eq!(
            reply(r#"{"type":"legacy-user-token","id":3,"token":"t"}"#),
            (3, Some("t".to_owned()), None)
        );
        assert_eq!(
            reply(r#"{"type":"legacy-user-token","id":4,"token":null,"error":"timed out"}"#),
            (4, None, Some("timed out".to_owned()))
        );
    }

    /// 导入器先于主进程连上通道发问：等通道连上再发，应答回到发问的一方。
    #[tokio::test]
    async fn a_request_waits_for_the_channel_and_gets_its_reply() {
        let lifecycle = Arc::new(Lifecycle::new(false));
        let asking = tokio::spawn({
            let lifecycle = lifecycle.clone();
            async move { lifecycle.legacy_user_token().await }
        });
        tokio::task::yield_now().await;
        let (connection, mut frames) = lifecycle.connect().unwrap();
        let frame: serde_json::Value = serde_json::from_str(&frames.recv().await.unwrap()).unwrap();
        assert_eq!(frame["type"], "legacy-user-token-request");
        lifecycle.receive(
            connection,
            &serde_json::json!({ "type": "legacy-user-token", "id": frame["id"], "token": "t" })
                .to_string(),
        );
        assert_eq!(asking.await.unwrap().unwrap().as_deref(), Some("t"));
    }

    /// `--standalone`：连上过的通道全部断开时宿主退出，在途的请求失败；之后不再接受新的通道。断开的同时就在退出，分级看不到
    /// 「没有客户端、还没退出」的中间状态。
    #[tokio::test]
    async fn a_standalone_host_exits_when_the_last_channel_closes() {
        let lifecycle = Arc::new(Lifecycle::new(true));
        let (first, _first_frames) = lifecycle.connect().unwrap();
        let (second, mut second_frames) = lifecycle.connect().unwrap();
        lifecycle.disconnect(first);
        assert_eq!(lifecycle.attending(), Some(1));
        // 还有一条：照常，请求发给剩下的那条
        let asking = tokio::spawn({
            let lifecycle = lifecycle.clone();
            async move { lifecycle.legacy_user_token().await }
        });
        assert!(second_frames.recv().await.is_some());
        lifecycle.disconnect(second);
        assert_eq!(lifecycle.attending(), None);
        lifecycle.exited().await;
        assert!(asking.await.unwrap().is_err());
        assert!(lifecycle.connect().is_none());
    }

    /// 后台服务在通道全部断开后照常运行，新的客户端还能连上；发给断开的通道的请求失败。
    #[tokio::test]
    async fn a_daemon_keeps_running_without_clients() {
        let lifecycle = Arc::new(Lifecycle::new(false));
        let (first, mut frames) = lifecycle.connect().unwrap();
        let asking = tokio::spawn({
            let lifecycle = lifecycle.clone();
            async move { lifecycle.legacy_user_token().await }
        });
        assert!(frames.recv().await.is_some());
        lifecycle.disconnect(first);
        assert!(asking.await.unwrap().is_err());
        assert!(lifecycle.state.lock().unwrap().exit.is_none());
        assert_eq!(lifecycle.attending(), Some(0));
        assert!(lifecycle.connect().is_some());
        // 退出时先等轮次跑完，分级照常跟着客户端
        lifecycle.request_exit("asked to shut down");
        assert_eq!(lifecycle.attending(), Some(1));
    }

    /// 后台服务收到 shutdown 时退出。
    #[tokio::test]
    async fn shutdown_exits() {
        let lifecycle = Arc::new(Lifecycle::new(false));
        let (connection, _frames) = lifecycle.connect().unwrap();
        lifecycle.receive(connection, r#"{"type":"shutdown"}"#);
        assert_eq!(lifecycle.wait_exit_reason().await, "asked to shut down");
        assert!(!lifecycle.is_fast_exit());
    }

    /// 快速退出记录原因、置位 fast_exit，并支持等待通道发完 Close 帧后断开。
    #[tokio::test]
    async fn fast_exit_records_reason_and_waits_for_clients() {
        let lifecycle = Arc::new(Lifecycle::new(false));
        let (connection, _frames) = lifecycle.connect().unwrap();
        let waiter = tokio::spawn({
            let lifecycle = lifecycle.clone();
            async move { lifecycle.wait_exit_reason().await }
        });
        lifecycle.request_fast_exit("signal sigterm");
        assert_eq!(waiter.await.unwrap(), "signal sigterm");
        assert_eq!(lifecycle.exit_reason(), Some("signal sigterm"));
        assert!(lifecycle.is_fast_exit());
        let drain = tokio::spawn({
            let lifecycle = lifecycle.clone();
            async move {
                lifecycle
                    .wait_no_clients(std::time::Duration::from_secs(1))
                    .await;
            }
        });
        lifecycle.disconnect(connection);
        drain.await.unwrap();
        assert_eq!(lifecycle.clients(), 0);
    }

    /// 后台服务进入退出阶段后、调用 close_clients 之前不关闭已有通道也不冻结分级；
    /// 调用 close_clients 后才唤醒通道发 Close 1001 并冻结分级。
    #[tokio::test]
    async fn close_clients_defers_channel_close_until_turns_finish() {
        let lifecycle = Arc::new(Lifecycle::new(false));
        let (_connection, _frames) = lifecycle.connect().unwrap();
        let closer = tokio::spawn({
            let lifecycle = lifecycle.clone();
            async move { lifecycle.wait_close_reason().await }
        });
        lifecycle.request_exit("asked to stop");
        tokio::task::yield_now().await;
        assert!(!closer.is_finished());
        assert_eq!(lifecycle.attending(), Some(1));

        lifecycle.close_clients();
        assert_eq!(closer.await.unwrap(), "asked to stop");
        assert_eq!(lifecycle.attending(), None);
    }
}
