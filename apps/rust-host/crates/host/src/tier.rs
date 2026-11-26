//! 宿主的分级（`ftai_ext::presence`）：有生命周期通道连着（桌面端主进程、启动入口），或有人拿着（`presence::hold`：命令行
//! 安装的宿主开着远程控制时由远程控制拿着，外部入口经宿主协议的 `host.attend` 拿着）就是 Attended；否则还有会话在跑就是
//! Draining，再否则 Idle。客户端只数生命周期通道：渲染进程、手机远程控制、`POST /shutdown` 都不算。
//!
//! 切换时记日志。插件按分级启停自己的后台活动；离开 Attended 时审批与提问按没有界面处理（Agent 核心的
//! `Interactions::set_attended`）。宿主协议上的 `host.status` 给出当前的分级与客户端数，供走查读取；另带命令沙箱的状况
//! （`commandSandbox`：`ready`、`missing`、`unusable`、`unsupported`，见 `ftai_agent::sandbox::runner::Availability`），
//! 命令行据此提示 Linux 上安装 bubblewrap。
//!
//! `host.attend` 是流式方法：订阅着就拿着一份，先推一条 null 表示已经拿着，之后不再推；取消订阅或连接断开时放下。给命令行的
//! `ftai run` 用（docs/rust-host/cli.md）：它在跑时宿主照常运行（定时任务、远程控制、MCP 等），同桌面端开着。不让它连
//! 生命周期通道，是因为通道上有只有主进程答得了的请求（导入时取旧登录令牌），发给最早连上的那条。

use std::sync::Arc;
use std::time::Duration;

use ftai_agent::remote::ENGINE;
use ftai_ext::AgentStatusPoint;
use ftai_ext::presence::{PRESENCE, Presence, Tier};
use ftai_framework::Context;
use ftai_remote::{REMOTE, RemoteError};
use futures::StreamExt;
use serde::Serialize;
use tokio::sync::Notify;

use crate::lifecycle::Lifecycle;

/// Draining 期间多久再核对一次：会话从「接着要跑」直接变回空闲时不一定有状态通知。
const DRAINING_CHECK: Duration = Duration::from_secs(5);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    tier: Tier,
    clients: usize,
    command_sandbox: &'static str,
}

/// 在根上下文上提供分级并跟随它的输入。在注册插件之前调用：插件 apply 时就能取到。
pub fn keep(ctx: &Context, lifecycle: Arc<Lifecycle>) -> anyhow::Result<()> {
    let presence = Arc::new(Presence::new());
    ctx.provide(PRESENCE, presence.clone())?;
    if let Some(remote) = ctx.get(REMOTE) {
        let (presence, lifecycle) = (presence.clone(), lifecycle.clone());
        remote.call(ctx, "host.status", move |_: serde_json::Value| {
            let (tier, clients) = (presence.tier(), lifecycle.clients());
            async move {
                // 宿主启动时已探测（核心的 `tool-bash`），一般是缓存；还没探测时在阻塞任务里探测
                let command_sandbox =
                    tokio::task::spawn_blocking(ftai_agent::sandbox::runner::availability)
                        .await
                        .map_err(RemoteError::internal)?
                        .as_str();
                Ok::<_, RemoteError>(Status {
                    tier,
                    clients,
                    command_sandbox,
                })
            }
        })?;
        let root = ctx.clone();
        remote.stream(ctx, "host.attend", move |(): ()| {
            let hold = ftai_ext::presence::hold(&root);
            futures::stream::once(async { Ok::<_, RemoteError>(()) })
                .chain(futures::stream::pending())
                // 流活多久就拿多久：放下（`Hold` 丢掉）随流被取消或连接断开
                .map(move |item| {
                    let _ = &hold;
                    item
                })
        })?;
    }
    let nudge = Arc::new(Notify::new());
    let nudging = nudge.clone();
    ctx.on::<AgentStatusPoint, _, _>(move |_| {
        nudging.notify_one();
        async {}
    });
    let mut changes = lifecycle.changes();
    let mut holds = presence.holds();
    let root = ctx.clone();
    ctx.spawn(async move {
        loop {
            // `--standalone` 的宿主在退出：分级停在原处，在跑的轮次由退出流程取消（见 Lifecycle::attending）
            let Some(clients) = lifecycle.attending() else {
                return;
            };
            let held = presence.held();
            let tier = if clients > 0 || held {
                Tier::Attended
            } else if root.get(ENGINE).is_some_and(|engine| {
                engine
                    .live_sessions()
                    .iter()
                    .any(|session| session.active())
            }) {
                Tier::Draining
            } else {
                Tier::Idle
            };
            if presence.set(tier) {
                tracing::info!(?tier, clients, held, "host tier changed");
            }
            let check = async {
                if tier == Tier::Draining {
                    tokio::time::sleep(DRAINING_CHECK).await;
                } else {
                    std::future::pending::<()>().await;
                }
            };
            tokio::select! {
                changed = changes.changed() => if changed.is_err() { return },
                changed = holds.changed() => if changed.is_err() { return },
                () = nudge.notified() => {}
                () = check => {}
            }
        }
    });
    Ok(())
}
