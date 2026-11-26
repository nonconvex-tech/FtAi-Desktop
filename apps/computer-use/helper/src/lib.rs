//! 电脑操控小程序（`FtAi Computer Use.app`）的库部分。
//!
//! 分层：
//! - 与平台无关、用假系统单测的：`config`（限额）、`system`（注入用的抽象）、
//!   `snapshot`（裁剪、编号、搜索）、`refusal`（固定拒绝）、`screenshots`（截图文件）、
//!   `focus_guard`（前台被抢时还不还）、`launch_watch`（启动后的后台监视）、
//!   `foreground`（短抢前台的暂扣看门狗、动作之后的善后）、`service`（JSON-RPC 请求处理）、
//!   `prompted`（权限「申请过」的标记与搬到安装包外后的一次性清除）；
//! - 只在 macOS 编译的：`server`（socket、单实例、调用方核对、闲置退出）、
//!   `peer`（代码签名核对）、`macos`（真实的 AX、截图、应用列表）、
//!   `logfile`（文件日志，只由 `main` 安装）。

pub mod config;
pub mod focus_guard;
mod foreground;
mod launch_watch;
pub mod prompted;
pub mod refusal;
pub mod screenshots;
pub mod service;
pub mod snapshot;
pub mod system;

#[cfg(target_os = "macos")]
pub mod logfile;
#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(target_os = "macos")]
pub mod peer;
#[cfg(target_os = "macos")]
pub mod server;
