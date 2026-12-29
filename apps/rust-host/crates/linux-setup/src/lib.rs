//! 命令行安装的宿主在 Linux 上要系统配合的两件事：开机自启（[`autostart`]）与命令沙箱用的 bubblewrap（[`bubblewrap`]）。
//!
//! 命令行工具（`crates/cli`）设置、诊断它们，远程控制（`plugins/remote-control`）把状况与修复命令报给控制端。两处的判断与
//! 命令都在这里，免得终端里说正常、桌面端却提示要修。

pub mod autostart;
pub mod bubblewrap;
