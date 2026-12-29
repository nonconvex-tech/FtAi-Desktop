//! 报给控制端的服务器健康摘要：命令沙箱能不能用、重启后会不会自己起来。两样坏了用户在桌面端只看到「每条命令都要确认」
//! 「重启后再也连不上」，原因与修复命令原来只有在服务器上运行 `ftai doctor` 才看得到。
//!
//! 只有 Linux 有：别的平台的沙箱不用装；开机自启只对命令行安装的宿主有意义，桌面端由用户自己打开。判断与命令和
//! `ftai doctor` 是同一份（`ftai_linux_setup`）。

use std::time::Duration;

use ftai_agent::sandbox::runner::{Availability, availability};
use ftai_linux_setup::autostart::{self, State};
use ftai_linux_setup::bubblewrap;

use crate::rpc::HostInfo;

/// 探测最多占用这么久。要起几个 `systemctl`，平时几十毫秒；用户的 systemd 没响应时不能拖着连接不就绪。
const TIMEOUT: Duration = Duration::from_secs(3);

/// 补上健康摘要；不是 Linux、探测超时的留空，控制端不提醒。
pub(crate) async fn describe(mut info: HostInfo) -> HostInfo {
    if !cfg!(target_os = "linux") {
        return info;
    }
    let unattended = info.unattended;
    let probe =
        tokio::task::spawn_blocking(move || (availability(), unattended.then(autostart::state)));
    match tokio::time::timeout(TIMEOUT, probe).await {
        Ok(Ok((sandbox, autostart))) => {
            info.set_sandbox(sandbox);
            if let Some(state) = autostart {
                info.set_autostart(state);
            }
        }
        Ok(Err(error)) => tracing::warn!("remote-control: checking this host failed: {error}"),
        Err(_) => tracing::warn!("remote-control: checking this host timed out"),
    }
    info
}

impl HostInfo {
    fn set_sandbox(&mut self, sandbox: Availability) {
        self.command_sandbox = Some(sandbox.as_str().to_owned());
        // 装了却用不了多半是容器或系统的限制，没有一条命令能修好
        self.sandbox_install_command =
            (sandbox == Availability::Missing).then(bubblewrap::fix_command);
    }

    /// 服务此刻没在跑（`running`）不算问题：控制端既然连着，后台服务就在，下次开机照常由它拉起。
    fn set_autostart(&mut self, state: State) {
        let (autostart, fix) = match state {
            State::Unsupported => ("unsupported", None),
            State::Off => ("off", Some(autostart::ENABLE_COMMAND.to_owned())),
            State::On {
                linger: Some(command),
                ..
            } => ("needsLinger", Some(command)),
            State::On { linger: None, .. } => ("enabled", None),
        };
        self.autostart = Some(autostart.to_owned());
        self.autostart_fix_command = fix;
    }
}

#[cfg(test)]
mod tests {
    use ftai_agent::sandbox::runner::Runner;

    use super::*;

    #[test]
    fn a_fix_is_offered_only_where_one_command_helps() {
        let sandbox = |availability| {
            let mut info = HostInfo::default();
            info.set_sandbox(availability);
            (
                info.command_sandbox.unwrap(),
                info.sandbox_install_command.is_some(),
            )
        };
        assert_eq!(
            sandbox(Availability::Ready(Runner::Bwrap)),
            ("ready".into(), false)
        );
        assert_eq!(sandbox(Availability::Missing), ("missing".into(), true));
        assert_eq!(sandbox(Availability::Unusable), ("unusable".into(), false));

        let autostart = |state| {
            let mut info = HostInfo::default();
            info.set_autostart(state);
            (info.autostart.unwrap(), info.autostart_fix_command)
        };
        let on = |linger: Option<&str>, running| State::On {
            linger: linger.map(str::to_owned),
            running,
        };
        assert_eq!(autostart(State::Unsupported), ("unsupported".into(), None));
        assert_eq!(
            autostart(State::Off),
            ("off".into(), Some("ftai remote on --autostart".into()))
        );
        assert_eq!(
            autostart(on(Some("sudo loginctl enable-linger me"), true)),
            (
                "needsLinger".into(),
                Some("sudo loginctl enable-linger me".into())
            )
        );
        for running in [true, false] {
            assert_eq!(autostart(on(None, running)), ("enabled".into(), None));
        }
    }

    /// 旧版被控端报来的没有新的几项，照样读得出来；读出来是「不知道」，不提醒。
    #[test]
    fn older_hosts_report_no_health() {
        let info: HostInfo = serde_json::from_value(serde_json::json!({
            "appVersion": "0.16.10", "os": "linux", "arch": "x86_64", "localIp": null, "unattended": true,
        }))
        .unwrap();
        assert_eq!(
            info,
            HostInfo {
                app_version: "0.16.10".into(),
                os: "linux".into(),
                arch: "x86_64".into(),
                unattended: true,
                ..HostInfo::default()
            }
        );
    }
}
