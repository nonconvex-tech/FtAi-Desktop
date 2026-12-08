//! 会话名下的用户终端，同 0.12 的 `TerminalController`（派生自 `api-terminal-controller`）。
//!
//! 与 0.12 的差别：终端按会话 id 归属，但不打开会话，
//! 起终端的目录从会话日志里读；会话归档、宿主退出时结束它的终端（0.12 是会话的 Agent 释放时）。
//! 用户终端不进沙箱、不走审批（同 0.12），所以不看会话的权限模式。
//!
//! 一个 id 的创建是幂等的：并发的创建共用同一次分配；关掉的 id 在这个宿主的生命期内不能再建。
//! 分配在单独的任务里跑完并提交，请求中途取消时清理这次起的进程；清理失败时留下失败的分配记录占着名额，
//! 之后显式关闭或会话结束时再清。

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_remote::RemoteError;
use futures::FutureExt;
use futures::future::{BoxFuture, Shared};
use serde::Deserialize;
use serde_json::json;

use crate::abort::Abort;
use crate::process::{Launcher, ResolveError, SpawnSpec};
use crate::retention::{Failed, RetentionPolicy, TerminalRetention};
use crate::shells::{WindowsDirs, discover_shells, resolve_shell};
use crate::terminal::BrowserTerminal;
use crate::types::{
    TerminalCreateRequest, TerminalEnvironment, TerminalFrame, TerminalRetentionFrame,
    TerminalShell, TerminalState, WebTerminalInfo, bad_request, closed_in_session, unavailable,
};

/// 部署的上限与可选的 shell 配置，缺省值同 0.12。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    /// 给用户 shell 加的环境变量（组合里写 COLORTERM、TERM_PROGRAM 等）。
    pub env: std::collections::BTreeMap<String, String>,
    /// 指定的 shell；不给时用执行环境的默认 shell。
    pub shell: Option<TerminalShellConfig>,
    /// 新建终端时可选的 shell（名字或路径）。
    pub shell_candidates: Vec<String>,
    /// 每个会话保留的终端与进行中的分配的上限。
    pub max_terminals: usize,
    pub max_cols: u16,
    pub max_rows: u16,
    /// 重连时还原的回滚行数。
    pub scrollback: usize,
    /// 每个输出跟随者排队的上限（UTF-8 字节），超过时断开它。
    pub max_buffered_bytes: usize,
    /// 单次输入的上限（UTF-8 字节）。
    pub max_input_bytes: usize,
    /// 结束进程的宽限（毫秒）。
    pub dispose_grace_ms: u64,
    /// 没有窗口持有、确认空闲多久后回收（毫秒）；0 为不回收。
    pub unattended_timeout_ms: u64,
    pub activity_poll_interval_ms: u64,
    pub cleanup_retry_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TerminalShellConfig {
    pub path: String,
    pub name: String,
    #[serde(default)]
    pub args: Vec<String>,
}

impl Default for Config {
    fn default() -> Config {
        Config {
            env: Default::default(),
            shell: None,
            shell_candidates: ["zsh", "bash", "fish", "pwsh", "powershell", "cmd"]
                .map(str::to_owned)
                .to_vec(),
            max_terminals: 8,
            max_cols: 500,
            max_rows: 200,
            scrollback: 1000,
            max_buffered_bytes: 2 * 1024 * 1024,
            max_input_bytes: 64 * 1024,
            dispose_grace_ms: 1000,
            unattended_timeout_ms: 7_200_000,
            activity_poll_interval_ms: 30_000,
            cleanup_retry_ms: 60_000,
        }
    }
}

impl Config {
    /// 间隔不能为 0（会空转）。
    pub fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.activity_poll_interval_ms > 0,
            "activityPollIntervalMs must be positive"
        );
        anyhow::ensure!(self.cleanup_retry_ms > 0, "cleanupRetryMs must be positive");
        anyhow::ensure!(
            self.max_terminals > 0 && self.max_cols >= 2 && self.max_rows >= 1,
            "terminal limits are too small"
        );
        Ok(())
    }

    fn policy(&self) -> RetentionPolicy {
        RetentionPolicy {
            unattended_timeout: Duration::from_millis(self.unattended_timeout_ms),
            poll_interval: Duration::from_millis(self.activity_poll_interval_ms),
            cleanup_retry: Duration::from_millis(self.cleanup_retry_ms),
        }
    }

    fn shell(&self) -> Option<TerminalShell> {
        self.shell.as_ref().map(|shell| TerminalShell {
            path: shell.path.clone(),
            name: shell.name.clone(),
            args: shell.args.clone(),
        })
    }
}

/// 会话的工作目录：环境查询读日志里记的（不核对），新建终端用核对过的。
pub trait SessionDirectories: Send + Sync {
    fn current(&self, session_id: &str) -> String;
    fn ensure(&self, session_id: &str) -> BoxFuture<'static, Result<String, RemoteError>>;
}

type Pending = Shared<BoxFuture<'static, Result<BrowserTerminal, RemoteError>>>;
type Cleanup = Shared<BoxFuture<'static, Result<(), RemoteError>>>;

/// 一次失败的分配：占着名额，直到它的进程清理成功。
struct Allocation {
    info: WebTerminalInfo,
    cleanup: TerminalRetention,
}

#[derive(Default)]
struct OwnerState {
    terminals: Vec<(String, BrowserTerminal)>,
    pending: HashMap<String, Pending>,
    allocations: Vec<(String, Allocation)>,
    closed: HashSet<String>,
    cleanup: Option<Cleanup>,
}

/// 一个会话名下的终端。
struct Owner {
    lifetime: Abort,
    state: Mutex<OwnerState>,
}

impl Owner {
    fn terminal(&self, id: &str) -> Option<BrowserTerminal> {
        let state = self.state.lock().unwrap();
        state
            .terminals
            .iter()
            .find(|(key, _)| key == id)
            .map(|(_, terminal)| terminal.clone())
    }
}

pub struct TerminalController {
    config: Config,
    launcher: Arc<dyn Launcher>,
    directories: Arc<dyn SessionDirectories>,
    windows: WindowsDirs,
    /// 会话 id 到它名下的终端；会话的清理任务结束时经弱引用摘掉自己。
    owners: Arc<Mutex<HashMap<String, Arc<Owner>>>>,
    lifetime: Abort,
    failed: Failed,
}

fn resolve_failed(error: ResolveError) -> RemoteError {
    RemoteError::internal(error.message())
}

fn cancelled(reason: String) -> RemoteError {
    RemoteError::new("cancelled", reason).with_details(json!({}))
}

/// 区分「请求取消/宿主插件撤销」与「会话 owner 被并发 dispose」：
/// 前者返回 `cancelled`，后者返回 `terminal/unavailable`，让客户端按缺失终端自动重启。
fn allocation_abort_error(
    cancel: &Abort,
    controller: &Abort,
    owner: &Abort,
) -> Option<RemoteError> {
    if let Some(reason) = cancel.reason() {
        return Some(cancelled(reason));
    }
    if let Some(reason) = controller.reason() {
        return Some(cancelled(reason));
    }
    owner.reason().map(|reason| unavailable(&reason))
}

/// 线上 id 只能是字母数字、`_`、`-`，最长 128（同 0.12）。
fn valid_identity(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

impl TerminalController {
    pub fn new(
        config: Config,
        launcher: Arc<dyn Launcher>,
        directories: Arc<dyn SessionDirectories>,
        windows: WindowsDirs,
    ) -> Arc<TerminalController> {
        Arc::new(TerminalController {
            config,
            launcher,
            directories,
            windows,
            owners: Arc::default(),
            lifetime: Abort::new(),
            failed: Arc::new(|error: RemoteError| {
                tracing::error!("Browser terminal cleanup failed: {}", error.message)
            }),
        })
    }

    fn owner(&self, session_id: &str) -> Arc<Owner> {
        let mut owners = self.owners.lock().unwrap();
        // 已 dispose 的 owner 只剩清理在跑。继续复用它会让这个会话的终端永远建不出来
        // （create 看到 lifetime 已 abort 就拒绝），所以换一个干净的；旧清理收尾时按
        // Arc::ptr_eq 判断，不会误删这里换上的新 owner。
        if let Some(existing) = owners.get(session_id)
            && !existing.lifetime.aborted()
        {
            return existing.clone();
        }
        let owner = Arc::new(Owner {
            lifetime: Abort::new(),
            state: Mutex::new(OwnerState::default()),
        });
        owners.insert(session_id.to_owned(), owner.clone());
        owner
    }

    fn existing_owner(&self, session_id: &str) -> Option<Arc<Owner>> {
        self.owners.lock().unwrap().get(session_id).cloned()
    }

    fn dimensions(&self, cols: f64, rows: f64) -> Result<(u16, u16), RemoteError> {
        let integral = |value: f64| value.fract() == 0.0 && value.is_finite();
        if !integral(cols)
            || !integral(rows)
            || cols < 2.0
            || cols > f64::from(self.config.max_cols)
            || rows < 1.0
            || rows > f64::from(self.config.max_rows)
        {
            return Err(bad_request(
                "Terminal dimensions exceed the configured limits",
            ));
        }
        Ok((cols as u16, rows as u16))
    }

    /// 会话日志里的当前目录与终端上限；不核对目录、不找 shell。
    pub fn environment(&self, session_id: &str) -> TerminalEnvironment {
        TerminalEnvironment {
            cwd: self.directories.current(session_id),
            max_input_bytes: self.config.max_input_bytes,
            max_cols: self.config.max_cols,
            max_rows: self.config.max_rows,
            scrollback: self.config.scrollback,
        }
    }

    /// 装着的 shell，配置的或默认的在前。
    pub async fn shells(&self) -> Result<Vec<TerminalShell>, RemoteError> {
        discover_shells(
            self.launcher.as_ref(),
            self.config.shell().as_ref(),
            &self.config.shell_candidates,
            &self.windows,
        )
        .await
        .map_err(resolve_failed)
    }

    /// 这个会话保留着的终端（含失败的分配），不打开会话。
    pub fn list(&self, session_id: &str) -> Vec<WebTerminalInfo> {
        let Some(owner) = self.existing_owner(session_id) else {
            return Vec::new();
        };
        let state = owner.state.lock().unwrap();
        state
            .terminals
            .iter()
            .map(|(_, terminal)| terminal.info())
            .chain(
                state
                    .allocations
                    .iter()
                    .map(|(_, allocation)| allocation.info.clone()),
            )
            .collect()
    }

    /// 所有会话当前处于运行中（含正在分配启动中）的终端数量（供桌面端空闲自动更新判定，避免打断活跃 shell）。
    pub fn running_count(&self) -> usize {
        // 先克隆 owner 句柄再逐个加锁，避免同时持有 owners 锁与 owner.state 锁
        let owners: Vec<Arc<Owner>> = self.owners.lock().unwrap().values().cloned().collect();
        owners
            .into_iter()
            .map(|owner| {
                let state = owner.state.lock().unwrap();
                let live_terminals = state
                    .terminals
                    .iter()
                    .filter(|(_, terminal)| terminal.info().state == TerminalState::Running)
                    .count();
                let live_allocations = state
                    .allocations
                    .iter()
                    .filter(|(_, allocation)| allocation.info.state == TerminalState::Running)
                    .count();
                live_terminals + live_allocations
            })
            .sum()
    }

    /// 按调用方生成的 id 起一个用户 shell（只起一次）。`cancel` 是这次请求的取消：分配完成前取消就清理这次的进程；
    /// 已提交的终端不随请求断开结束。
    pub async fn create(
        self: &Arc<Self>,
        session_id: &str,
        request: TerminalCreateRequest,
        cancel: Abort,
    ) -> Result<WebTerminalInfo, RemoteError> {
        if let Some(reason) = self.lifetime.reason() {
            return Err(cancelled(reason));
        }
        if !valid_identity(&request.id) {
            return Err(bad_request("Invalid terminal identity"));
        }
        let (cols, rows) = self.dimensions(request.cols, request.rows)?;
        let owner = self.owner(session_id);
        if let Some(reason) = owner.lifetime.reason() {
            // owner() 刚换上来的不会 abort；这里只会在取到 owner 之后、检查之前被并发 dispose 时命中。
            // 按「终端已不在」回，客户端会重启一个新的，而不是卡在连接断开。
            return Err(unavailable(&reason));
        }
        let id = request.id.clone();
        let pending = {
            let mut state = owner.state.lock().unwrap();
            if state.closed.contains(&id) {
                return Err(closed_in_session());
            }
            if let Some((_, terminal)) = state.terminals.iter().find(|(key, _)| *key == id) {
                return Ok(terminal.info());
            }
            match state.pending.get(&id) {
                Some(pending) => pending.clone(),
                None => {
                    let reserved: HashSet<&String> = state
                        .terminals
                        .iter()
                        .map(|(key, _)| key)
                        .chain(state.pending.keys())
                        .chain(state.allocations.iter().map(|(key, _)| key))
                        .collect();
                    if reserved.len() >= self.config.max_terminals {
                        return Err(RemoteError::new(
                            "terminal/limit-reached",
                            "Session terminal limit reached",
                        )
                        .with_details(json!({ "limit": self.config.max_terminals })));
                    }
                    // 先登记再起分配任务：任务完成时摘掉的一定是这一条
                    let (settle, settled) = tokio::sync::oneshot::channel();
                    let pending: Pending = async move {
                        settled.await.unwrap_or_else(|_| {
                            Err(RemoteError::internal("terminal allocation was lost"))
                        })
                    }
                    .boxed()
                    .shared();
                    state.pending.insert(id.clone(), pending.clone());
                    let controller = self.clone();
                    let owner = owner.clone();
                    let session_id = session_id.to_owned();
                    tokio::spawn(async move {
                        let result = controller
                            .allocate_and_commit(&session_id, &owner, &request, cols, rows, &cancel)
                            .await;
                        let _ = settle.send(result);
                    });
                    pending
                }
            }
        };
        let terminal = pending.await?;
        if owner.state.lock().unwrap().closed.contains(&id) {
            return Err(closed_in_session());
        }
        Ok(terminal.info())
    }

    async fn allocate_and_commit(
        self: &Arc<Self>,
        session_id: &str,
        owner: &Arc<Owner>,
        request: &TerminalCreateRequest,
        cols: u16,
        rows: u16,
        cancel: &Abort,
    ) -> Result<BrowserTerminal, RemoteError> {
        let result = self
            .allocate(session_id, owner, request, cols, rows, cancel)
            .await;
        let id = request.id.clone();
        {
            let mut state = owner.state.lock().unwrap();
            state.pending.remove(&id);
            if let Ok(terminal) = &result {
                state.terminals.push((id.clone(), terminal.clone()));
                state.allocations.retain(|(key, _)| *key != id);
            }
        }
        if let Ok(terminal) = &result {
            let closing = {
                let owner = owner.clone();
                let id = id.clone();
                Arc::new(move || {
                    owner.state.lock().unwrap().closed.insert(id.clone());
                }) as Arc<dyn Fn() + Send + Sync>
            };
            let closed = {
                let owner = Arc::downgrade(owner);
                Arc::new(move || {
                    if let Some(owner) = owner.upgrade() {
                        owner
                            .state
                            .lock()
                            .unwrap()
                            .terminals
                            .retain(|(key, _)| *key != id);
                    }
                }) as Arc<dyn Fn() + Send + Sync>
            };
            terminal.monitor(self.config.policy(), closing, closed, self.failed.clone());
        }
        result
    }

    async fn allocate(
        &self,
        session_id: &str,
        owner: &Arc<Owner>,
        request: &TerminalCreateRequest,
        cols: u16,
        rows: u16,
        cancel: &Abort,
    ) -> Result<BrowserTerminal, RemoteError> {
        if let Some(error) = allocation_abort_error(cancel, &self.lifetime, &owner.lifetime) {
            return Err(error);
        }
        let cwd = self.directories.ensure(session_id).await?;
        let shell = match &request.shell_path {
            None => resolve_shell(
                self.launcher.as_ref(),
                self.config.shell().as_ref(),
                &self.windows,
            )
            .await
            .map_err(resolve_failed)?,
            Some(path) => self
                .shells()
                .await?
                .into_iter()
                .find(|candidate| candidate.path == *path)
                .ok_or_else(|| {
                    RemoteError::internal(
                        "Selected shell is not available in this execution environment",
                    )
                })?,
        };
        let mut env: Vec<(String, Option<String>)> = self
            .config
            .env
            .iter()
            .map(|(name, value)| (name.clone(), Some(value.clone())))
            .collect();
        // 会话 id 交给 shell：`FTAI_SESSION_ID`，另给 0.12 的旧名 `DSH_SESSION_ID`（用户在终端里的脚本可能在用，等更新说明
        // 提示改用新名后的版本再删）；宿主自己的 ELECTRON_RUN_AS_NODE 不交出去：
        // 用户在终端里起的 Electron 应用（包括 `pnpm dev` 起的开发版）继承它会退化成 Node
        env.push(("FTAI_SESSION_ID".into(), Some(session_id.to_owned())));
        env.push(("DSH_SESSION_ID".into(), Some(session_id.to_owned())));
        env.push(("ELECTRON_RUN_AS_NODE".into(), None));
        let mut argv = vec![shell.path.clone()];
        argv.extend(shell.args.iter().cloned());
        let handle = self
            .launcher
            .spawn(SpawnSpec {
                argv,
                cwd: cwd.clone(),
                cols,
                rows,
                env,
                grace: Duration::from_millis(self.config.dispose_grace_ms),
            })
            .await
            .map_err(RemoteError::internal)?;
        let info = WebTerminalInfo {
            id: request.id.clone(),
            title: shell.name.clone(),
            shell,
            cwd,
            cols,
            rows,
            state: TerminalState::Running,
            exit_code: None,
            error: None,
            controller_id: None,
        };
        let Some(abort_error) = allocation_abort_error(cancel, &self.lifetime, &owner.lifetime)
        else {
            return Ok(BrowserTerminal::new(
                handle,
                info,
                self.config.scrollback,
                self.config.max_buffered_bytes,
            ));
        };
        let reason = abort_error.message.clone();
        // 分配完成前请求已取消（或会话、宿主正在结束）：清理这次起的进程。清理失败时留下失败的分配记录占着名额，
        // id 保持关闭，按重试间隔再清，之后显式关闭或会话结束时也会清
        let control = handle.control.clone();
        let inspected = control.clone();
        let id = request.id.clone();
        let cleanup_owner = Arc::downgrade(owner);
        let cleanup = TerminalRetention::new(
            self.config.policy(),
            Arc::new(move || inspected.inspect_activity()),
            Arc::new(move || {
                let control = control.clone();
                let owner = cleanup_owner.clone();
                let id = id.clone();
                async move {
                    if let Some(owner) = owner.upgrade() {
                        owner.state.lock().unwrap().closed.insert(id.clone());
                    }
                    control.terminate().await.map_err(RemoteError::internal)?;
                    if let Some(owner) = owner.upgrade() {
                        owner
                            .state
                            .lock()
                            .unwrap()
                            .allocations
                            .retain(|(key, _)| *key != id);
                    }
                    Ok(())
                }
                .boxed()
            }),
            self.failed.clone(),
        );
        owner.state.lock().unwrap().allocations.push((
            request.id.clone(),
            Allocation {
                info: WebTerminalInfo {
                    state: TerminalState::Failed,
                    error: Some(reason.clone()),
                    ..info
                },
                cleanup: cleanup.clone(),
            },
        ));
        match cleanup.close().await {
            Ok(()) => Err(abort_error),
            Err(error) => Err(RemoteError::internal(format!(
                "Terminal allocation cleanup failed: {reason}; {}",
                error.message
            ))),
        }
    }

    /// 窗口持有一个已有的终端（不打开会话、不拿输入）：先回确认，之后一直开着。
    pub fn retain(
        &self,
        session_id: &str,
        id: &str,
    ) -> Result<
        futures::stream::BoxStream<'static, Result<TerminalRetentionFrame, RemoteError>>,
        RemoteError,
    > {
        let closing = || unavailable("Terminal is closing or unavailable");
        let owner = self.existing_owner(session_id).ok_or_else(closing)?;
        if owner.lifetime.aborted() || owner.state.lock().unwrap().closed.contains(id) {
            return Err(closing());
        }
        owner.terminal(id).ok_or_else(closing)?.retain()
    }

    fn terminal(&self, session_id: &str, id: &str) -> Result<BrowserTerminal, RemoteError> {
        let missing = || unavailable("Terminal no longer exists in this Session");
        let owner = self.existing_owner(session_id).ok_or_else(missing)?;
        let terminal = owner.terminal(id).ok_or_else(missing)?;
        if owner.state.lock().unwrap().closed.contains(id) {
            return Err(closed_in_session());
        }
        Ok(terminal)
    }

    /// 接上终端（不把进程的生命绑在连接上）：先给屏幕，再给输出与状态变化。
    pub fn follow(
        &self,
        session_id: &str,
        id: &str,
        attachment: &str,
    ) -> Result<futures::stream::BoxStream<'static, Result<TerminalFrame, RemoteError>>, RemoteError>
    {
        if !valid_identity(attachment) {
            return Err(bad_request("Invalid terminal attachment identity"));
        }
        Ok(self.terminal(session_id, id)?.follow(attachment.to_owned()))
    }

    pub async fn write(
        &self,
        session_id: &str,
        id: &str,
        attachment: &str,
        data: String,
    ) -> Result<(), RemoteError> {
        if data.len() > self.config.max_input_bytes {
            return Err(bad_request("Terminal input exceeds the configured limit"));
        }
        self.terminal(session_id, id)?.write(attachment, data).await
    }

    pub async fn resize(
        &self,
        session_id: &str,
        id: &str,
        attachment: &str,
        cols: f64,
        rows: f64,
    ) -> Result<(), RemoteError> {
        let (cols, rows) = self.dimensions(cols, rows)?;
        self.terminal(session_id, id)?
            .resize(attachment, cols, rows)
            .await
    }

    /// 改名（去掉首尾空白后 1–120 个字符）。
    pub fn rename(&self, session_id: &str, id: &str, title: &str) -> Result<(), RemoteError> {
        if title.trim().is_empty() || title.encode_utf16().count() > 120 {
            return Err(bad_request("Terminal title must contain 1–120 characters"));
        }
        self.terminal(session_id, id)?
            .rename(title.trim().to_owned());
        Ok(())
    }

    /// 关掉一个 id（之后不能再建）并结束它的进程；重复关闭也成功。清理失败时终端留着，可以再关。
    pub async fn close(&self, session_id: &str, id: &str) -> Result<(), RemoteError> {
        // 如果已 dispose 的旧 owner 里仍留着该 id（如上次清理失败等待重试），先在旧 owner 上关，
        // 不要经 owner() 替换成空的新 owner 而把旧进程漏掉。
        let owner = match self.existing_owner(session_id) {
            Some(existing) if existing.lifetime.aborted() => {
                let holds_id = {
                    let state = existing.state.lock().unwrap();
                    state.terminals.iter().any(|(key, _)| key == id)
                        || state.pending.contains_key(id)
                        || state.allocations.iter().any(|(key, _)| key == id)
                };
                if holds_id {
                    existing
                } else {
                    self.owner(session_id)
                }
            }
            _ => self.owner(session_id),
        };
        let pending = {
            let mut state = owner.state.lock().unwrap();
            state.closed.insert(id.to_owned());
            state.pending.get(id).cloned()
        };
        // 创建在这之前就登记了分配；即使创建随后失败，这里也接手它起的进程
        if let Some(pending) = pending {
            let _ = pending.await;
        }
        if let Some(terminal) = owner.terminal(id) {
            terminal.close().await?;
            owner
                .state
                .lock()
                .unwrap()
                .terminals
                .retain(|(key, _)| key != id);
            return Ok(());
        }
        let allocation = {
            let state = owner.state.lock().unwrap();
            state
                .allocations
                .iter()
                .find(|(key, _)| key == id)
                .map(|(_, allocation)| allocation.cleanup.clone())
        };
        if let Some(cleanup) = allocation {
            cleanup.close().await?;
            owner
                .state
                .lock()
                .unwrap()
                .allocations
                .retain(|(key, _)| key != id);
        }
        Ok(())
    }

    /// 会话结束（归档）：结束它名下的全部终端与失败的分配。等进行中的创建落定；有清理失败时会话的记录留着，可以再来。
    pub async fn dispose_session(&self, session_id: &str) -> Result<(), RemoteError> {
        let Some(owner) = self.existing_owner(session_id) else {
            return Ok(());
        };
        self.dispose_owner(session_id, &owner).await
    }

    fn dispose_owner(&self, session_id: &str, owner: &Arc<Owner>) -> Cleanup {
        let mut state = owner.state.lock().unwrap();
        if let Some(cleanup) = &state.cleanup {
            return cleanup.clone();
        }
        owner.lifetime.abort("Terminal Session owner disposed");
        let owner_ref = owner.clone();
        let session_id = session_id.to_owned();
        let owners = Arc::downgrade(&self.owners);
        let task = tokio::spawn(async move {
            let pending: Vec<Pending> = owner_ref
                .state
                .lock()
                .unwrap()
                .pending
                .values()
                .cloned()
                .collect();
            for pending in pending {
                let _ = pending.await;
            }
            let (terminals, allocations) = {
                let state = owner_ref.state.lock().unwrap();
                (
                    state
                        .terminals
                        .iter()
                        .map(|(_, terminal)| terminal.clone())
                        .collect::<Vec<_>>(),
                    state
                        .allocations
                        .iter()
                        .map(|(_, allocation)| allocation.cleanup.clone())
                        .collect::<Vec<_>>(),
                )
            };
            let mut errors = Vec::new();
            for terminal in terminals {
                if let Err(error) = terminal.dispose().await {
                    errors.push(error.message);
                }
            }
            for cleanup in allocations {
                if let Err(error) = cleanup.dispose().await {
                    errors.push(error.message);
                }
            }
            let mut state = owner_ref.state.lock().unwrap();
            if !errors.is_empty() {
                state.cleanup = None;
                return Err(RemoteError::internal(format!(
                    "Session terminal cleanup failed: {}",
                    errors.join("; ")
                )));
            }
            state.terminals.clear();
            state.allocations.clear();
            drop(state);
            if let Some(owners) = owners.upgrade() {
                let mut owners = owners.lock().unwrap();
                if owners
                    .get(&session_id)
                    .is_some_and(|current| Arc::ptr_eq(current, &owner_ref))
                {
                    owners.remove(&session_id);
                }
            }
            Ok(())
        });
        let cleanup: Cleanup = async move {
            task.await
                .unwrap_or_else(|error| Err(RemoteError::internal(error)))
        }
        .boxed()
        .shared();
        state.cleanup = Some(cleanup.clone());
        cleanup
    }

    /// 插件停用（含「功能」页停用终端）、宿主退出：拒绝新的创建，结束全部会话的终端。
    pub async fn dispose(&self) -> Result<(), RemoteError> {
        self.lifetime.abort("Terminal controller disposed");
        self.close_all().await
    }

    /// 结束全部会话的终端，之后照常能建（宿主没有客户端连着时，`ftai_ext::presence`）。
    pub async fn close_all(&self) -> Result<(), RemoteError> {
        let owners: Vec<(String, Arc<Owner>)> = self
            .owners
            .lock()
            .unwrap()
            .iter()
            .map(|(id, owner)| (id.clone(), owner.clone()))
            .collect();
        // 先并发启动全部会话的清理，再逐一等待，避免多会话下清理耗时线性叠加。
        let cleanups: Vec<Cleanup> = owners
            .iter()
            .map(|(id, owner)| self.dispose_owner(id, owner))
            .collect();
        let mut errors = Vec::new();
        for cleanup in cleanups {
            if let Err(error) = cleanup.await {
                errors.push(error.message);
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(RemoteError::internal(format!(
                "Browser terminal cleanup failed: {}",
                errors.join("; ")
            )))
        }
    }
}
