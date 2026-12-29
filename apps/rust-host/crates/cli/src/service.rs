//! 后台服务生命周期管理：`ftai start`、`ftai stop`、`ftai restart`。
//!
//! 统一封装直启与 Linux systemd 用户服务的协同逻辑，避免再让用户通过 `ftai stop` 来「重启服务」，
//! 或误以为要前台运行 `ftai serve`。桌面安装包里没有后台服务，三个命令对应打开、退出、重启应用。

use std::process::ExitCode;
use std::time::Duration;

use serde_json::Value;

use crate::desktop;
use crate::host::{self, Launched};
use crate::messages::{Lang, Text};
use crate::style::Tone;
use ftai_linux_setup::autostart;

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

    let endpoint = match desktop::current() {
        Some(_) => super::connect(text).await?.0,
        None => launch_service().await?,
    };
    say!("{}", text.service_started(endpoint.pid));
    Ok(ExitCode::SUCCESS)
}

/// `ftai stop`：若设置了开机自启则先停掉 systemd 服务，再请求宿主优雅退出（等待进行中的对话完成）。
pub async fn stop(text: Text) -> anyhow::Result<ExitCode> {
    if desktop::current().is_some() {
        return quit_app(text).await;
    }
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
    let running = match host::find().await? {
        Some(Launched::Occupied(occ)) => return Err(super::Occupied(occ).into()),
        Some(Launched::Ready(endpoint)) => Some(endpoint),
        None => None,
    };
    if desktop::current().is_some() {
        return restart_app(text, running).await;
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

/// 退出应用：应用会先等在跑的对话（最多一分钟），这里等到它退出。
async fn quit_app(text: Text) -> anyhow::Result<ExitCode> {
    match host::find().await? {
        None => {
            say!("{}", text.app_not_running());
            return Ok(ExitCode::SUCCESS);
        }
        Some(Launched::Occupied(occ)) => return Err(super::Occupied(occ).into()),
        Some(Launched::Ready(_)) => {}
    }
    let output = tokio::process::Command::new(host::binary()?)
        .arg("--stop")
        .output()
        .await?;
    if !output.status.success() {
        anyhow::bail!("{}", String::from_utf8_lossy(&output.stderr).trim());
    }
    say!("{}", text.app_quit());
    Ok(ExitCode::SUCCESS)
}

/// 重启应用：由应用自己退出后再打开，退出的规则同 [`quit_app`]。
async fn restart_app(text: Text, running: Option<host::Endpoint>) -> anyhow::Result<ExitCode> {
    let Some(running) = running else {
        say!("{}", text.app_not_running());
        return Ok(ExitCode::FAILURE);
    };
    let client = host::Client::connect(&running).await?;
    client.call("host.restartApp", Value::Null).await?;
    // 先等它退出：等在跑的对话的时间不算在打开应用的时限里
    let mut alive = client.subscribe("host.attend", Value::Null);
    while alive.next().await.is_some() {}
    match desktop::ready(Some(running.pid)).await? {
        Launched::Ready(endpoint) => say!("{}", text.service_restarted(endpoint.pid)),
        Launched::Occupied(occ) => return Err(super::Occupied(occ).into()),
    }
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
