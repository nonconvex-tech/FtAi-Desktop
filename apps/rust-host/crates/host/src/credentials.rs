//! 打包版的凭据（`credentials-keyring`，组合那一行见 lib.rs 的 `credentials`）：macOS 与 Linux 上钥匙串经钥匙串小助手代办
//! （[`HelperKeyring`]），不经桌面端主进程，谁拉起宿主都一样。Windows 上宿主自己读写，见 windows_keyring.rs。
//!
//! 小助手是应用主程序以 Node 方式运行的 `ftai-keyring-helper.cjs`（为什么是它见那个文件的说明）。有请求时拉起，空闲
//! [`IDLE`] 后关掉它的 stdin 让它退出，不常驻占内存。请求经它的 stdin、应答经 stdout，每行一条 JSON，按 id 配对。

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::install::Install;
use ftai_plugin_credentials_keyring::keyring::{HostKeyring, KeyringEntry};
use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

/// 最后一个请求答完后小助手再留这么久：启动时连着读几个条目，不必每个都重新拉起。
const IDLE: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Op {
    Get,
    Set,
    Delete,
}

#[derive(Serialize)]
struct Request<'a> {
    id: u64,
    op: Op,
    service: &'a str,
    account: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<&'a str>,
}

/// 小助手的应答：get 给 `value`（没有条目时为 null），delete 给 `deleted`，失败时只有 `error`。
#[derive(Debug, Default, Deserialize)]
struct Reply {
    id: u64,
    #[serde(default)]
    value: Option<String>,
    #[serde(default)]
    deleted: Option<bool>,
    #[serde(default)]
    error: Option<String>,
}

/// 怎样拉起小助手：主程序、脚本与原生模块。
#[derive(Debug, Clone)]
struct Command {
    app: PathBuf,
    script: PathBuf,
    module: Option<PathBuf>,
}

/// 在跑的小助手。丢掉它就关掉了往它 stdin 写的通道，小助手读到结尾随之退出。
struct Running {
    generation: u64,
    lines: mpsc::UnboundedSender<String>,
    pending: HashMap<u64, oneshot::Sender<Reply>>,
}

#[derive(Default)]
struct State {
    running: Option<Running>,
    next_id: u64,
    generation: u64,
    /// 每个请求加一：空闲计时到点时据此判断其间有没有新请求。
    activity: u64,
}

/// 钥匙串小助手代办的钥匙串：每个操作是一次请求。克隆的句柄共用同一个小助手。
#[derive(Clone)]
pub struct HelperKeyring {
    command: Option<Command>,
    state: Arc<Mutex<State>>,
}

impl HelperKeyring {
    /// 安装里没有主程序或小助手脚本时（没有安装说明的宿主）每个操作都报错，不当作没有条目。
    pub fn new(install: &Install) -> HelperKeyring {
        let command = match (&install.app_executable, &install.keyring_helper) {
            (Some(app), Some(script)) => Some(Command {
                app: app.clone(),
                script: script.clone(),
                module: install.keyring_module.clone(),
            }),
            _ => None,
        };
        HelperKeyring {
            command,
            state: Arc::default(),
        }
    }

    async fn request(
        &self,
        op: Op,
        service: &str,
        account: &str,
        value: Option<&str>,
    ) -> anyhow::Result<Reply> {
        let Some(command) = &self.command else {
            anyhow::bail!("this installation has no keyring helper");
        };
        let (sender, receiver) = oneshot::channel();
        {
            let mut state = self.state.lock().unwrap();
            if state.running.is_none() {
                state.generation += 1;
                let generation = state.generation;
                state.running = Some(spawn(command, generation, self.state.clone())?);
            }
            state.next_id += 1;
            state.activity += 1;
            let id = state.next_id;
            let line = serde_json::to_string(&Request {
                id,
                op,
                service,
                account,
                value,
            })?;
            let running = state.running.as_mut().expect("just started");
            running.pending.insert(id, sender);
            if running.lines.send(line).is_err() {
                // 写 stdin 的任务已经结束（小助手刚退出）：丢掉它，这个请求失败，下一个请求重新拉起
                state.running = None;
                anyhow::bail!("the keyring helper is gone");
            }
        }
        // 不设超时：钥匙串上锁时系统会请用户解锁，等多久由用户决定；小助手退出时请求随之失败
        let reply = receiver
            .await
            .map_err(|_| anyhow::anyhow!("the keyring helper exited before answering"))?;
        self.close_when_idle();
        if let Some(error) = reply.error {
            anyhow::bail!("keyring {op:?} failed in the keyring helper: {error}");
        }
        Ok(reply)
    }

    /// [`IDLE`] 之后仍没有新请求、也没有在途的，就关掉小助手。
    fn close_when_idle(&self) {
        let activity = self.state.lock().unwrap().activity;
        let state = Arc::downgrade(&self.state);
        tokio::spawn(async move {
            tokio::time::sleep(IDLE).await;
            let Some(state) = state.upgrade() else {
                return;
            };
            let mut state = state.lock().unwrap();
            let idle = state.activity == activity
                && state
                    .running
                    .as_ref()
                    .is_some_and(|running| running.pending.is_empty());
            if idle {
                state.running = None;
            }
        });
    }
}

/// 拉起小助手与读写它的三个任务：写 stdin、读 stdout 分发应答、stderr 记进日志。stdout 结束时（小助手退出）还没应答的请求一律失败。
fn spawn(command: &Command, generation: u64, state: Arc<Mutex<State>>) -> anyhow::Result<Running> {
    let mut process = tokio::process::Command::new(&command.app);
    process
        .arg(&command.script)
        .args(&command.module)
        .env("ELECTRON_RUN_AS_NODE", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = process.spawn().map_err(|error| {
        anyhow::anyhow!(
            "cannot start the keyring helper {}: {error}",
            command.app.display()
        )
    })?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let (lines, mut outgoing) = mpsc::unbounded_channel::<String>();
    tokio::spawn(async move {
        while let Some(mut line) = outgoing.recv().await {
            line.push('\n');
            if stdin.write_all(line.as_bytes()).await.is_err() {
                break;
            }
        }
        // 通道关了（空闲或宿主在退出）：丢掉 stdin，小助手读到结尾，答完在途的就退出
    });
    tokio::spawn(async move {
        let mut replies = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = replies.next_line().await {
            let reply = match serde_json::from_str::<Reply>(&line) {
                Ok(reply) => reply,
                Err(error) => {
                    tracing::warn!("ignored an invalid keyring helper reply: {error}");
                    continue;
                }
            };
            let waiter = state
                .lock()
                .unwrap()
                .running
                .as_mut()
                .filter(|running| running.generation == generation)
                .and_then(|running| running.pending.remove(&reply.id));
            if let Some(waiter) = waiter {
                let _ = waiter.send(reply);
            }
        }
        let _ = child.wait().await;
        // 还是这一代就丢掉它：等着的请求随发送端一起失败，下一个请求重新拉起
        let mut state = state.lock().unwrap();
        if state
            .running
            .as_ref()
            .is_some_and(|running| running.generation == generation)
        {
            state.running = None;
        }
    });
    tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if !line.trim().is_empty() {
                tracing::warn!("keyring helper: {line}");
            }
        }
    });
    Ok(Running {
        generation,
        lines,
        pending: HashMap::new(),
    })
}

impl HostKeyring for HelperKeyring {
    fn get(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<Option<String>>> {
        let keyring = self.clone();
        Box::pin(async move {
            let reply = keyring
                .request(Op::Get, &entry.service, &entry.account, None)
                .await?;
            Ok(reply.value)
        })
    }

    fn set(&self, entry: KeyringEntry, value: String) -> BoxFuture<'static, anyhow::Result<()>> {
        let keyring = self.clone();
        Box::pin(async move {
            keyring
                .request(Op::Set, &entry.service, &entry.account, Some(&value))
                .await?;
            Ok(())
        })
    }

    fn delete(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<bool>> {
        let keyring = self.clone();
        Box::pin(async move {
            let reply = keyring
                .request(Op::Delete, &entry.service, &entry.account, None)
                .await?;
            reply
                .deleted
                .ok_or_else(|| anyhow::anyhow!("keyring delete answered without `deleted`"))
        })
    }
}
