//! 后台服务生命周期管理：`ftai start`、`ftai stop`、`ftai restart`。
//!
//! 统一封装直启与 Linux systemd 用户服务的协同逻辑，避免再让用户通过 `ftai stop` 来「重启服务」，
//! 或误以为要前台运行 `ftai serve`。

use std::process::ExitCode;
use std::time::Duration;

use crate::autostart;
use crate::host::{self, Launched};
use crate::messages::{Lang, Text};
use crate::style::Tone;

/// 通过 systemd 启动后等待宿主就绪的轮询上限。
const START_WAIT: Duration = Duration::from_secs(5);
const POLL_INTERVAL: Duration = Duration::from_millis(120);

/// `ftai start`：后台服务已在运行时直接提示，未运行时拉起（已配置 systemd 自启时优先由 systemd 启动）。
pub async fn start(text: Text) -> anyhow::Result<ExitCode> {
    if let Some(launched) = host::find().await? {
        return match launched {
            Launched::Ready(ep) => {
                say!("{}", text.service_already_running(ep.pid));
                Ok(ExitCode::SUCCESS)
            }
            Launched::Occupied(occ) => Err(super::Occupied(occ).into()),
        };
    }

    let endpoint = launch_service().await?;
    say!("{}", text.service_started(endpoint.pid));
    Ok(ExitCode::SUCCESS)
}

/// `ftai stop`：若设置了开机自启则先停掉 systemd 服务，再请求宿主优雅退出（等待进行中的对话完成）。
pub async fn stop(text: Text) -> anyhow::Result<ExitCode> {
    let autostart = tokio::task::spawn_blocking(autostart::stop).await?;
    let status = tokio::process::Command::new(host::binary()?)
        .arg("--stop")
        .status()
        .await?;
    let stopped = match autostart {
        Ok(enabled) => {
            if enabled {
                say!("{}", text.stopped_with_autostart());
            }
            status.success()
        }
        Err(error) => {
            eprintln!("{}", text.autostart_stop_failed(&format!("{error:#}")));
            false
        }
    };
    Ok(if stopped {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    })
}

/// `ftai restart`：优雅停止当前后台服务后立即重新启动；不触碰属于另一份安装的后台服务。
pub async fn restart(text: Text) -> anyhow::Result<ExitCode> {
    if let Some(Launched::Occupied(occ)) = host::find().await? {
        return Err(super::Occupied(occ).into());
    }

    // 先停掉开机自启守护进程（若有），再优雅停止当前宿主进程
    let autostart_stop = tokio::task::spawn_blocking(autostart::stop).await?;
    if let Err(error) = autostart_stop {
        eprintln!("{}", text.autostart_stop_failed(&format!("{error:#}")));
        return Ok(ExitCode::FAILURE);
    }

    // 仅在宿主实际运行时执行 `--stop`，避免对本就未运行的服务输出干扰信息
    if matches!(host::find().await?, Some(Launched::Ready(_))) {
        let status = tokio::process::Command::new(host::binary()?)
            .arg("--stop")
            .status()
            .await?;
        if !status.success() {
            let msg = match text.lang() {
                Lang::Zh => "停止后台服务失败，请先运行 ftai status 检查状态",
                Lang::En => "Failed to stop the background service. Run ftai status to check",
            };
            eprintln!("{}", text.style().marked(Tone::Bad, msg));
            return Ok(ExitCode::FAILURE);
        }
    }

    let endpoint = launch_service().await?;
    say!("{}", text.service_restarted(endpoint.pid));
    Ok(ExitCode::SUCCESS)
}

/// 拉起后台服务并返回就绪端点：若已配置 systemd 用户服务则先由 systemd 拉起并等待就绪，否则直接拉起宿主。
async fn launch_service() -> anyhow::Result<host::Endpoint> {
    let started_by_systemd = tokio::task::spawn_blocking(autostart::start_if_enabled)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or(false);

    if started_by_systemd {
        let deadline = tokio::time::Instant::now() + START_WAIT;
        while tokio::time::Instant::now() < deadline {
            match host::find().await? {
                Some(Launched::Ready(ep)) => return Ok(ep),
                Some(Launched::Occupied(occ)) => return Err(super::Occupied(occ).into()),
                None => tokio::time::sleep(POLL_INTERVAL).await,
            }
        }
    }

    match host::launch(false).await? {
        Launched::Ready(ep) => Ok(ep),
        Launched::Occupied(occ) => Err(super::Occupied(occ).into()),
    }
}
