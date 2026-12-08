//! 电脑操控小程序（`FtAi Computer Use.app`）的库部分。
//!
//! 分层：
//! - 与平台无关、用假系统单测的：`config`（限额）、`system`（注入用的抽象）、`base64`（帧与图标的编码）、
//!   `h264`（取流声明的编码档次、改写 SPS 写明码流没有帧重排）、
//!   `snapshot`（裁剪、编号、搜索）、`refusal`（固定拒绝）、`screenshots`（截图文件）、
//!   `conversation`（请求是哪个对话发来的）、`cursor`（真实屏幕上的光标按对话记账）、
//!   `focus_guard`（前台被抢时还不还）、`launch_watch`（启动后的后台监视）、
//!   `foreground`（短抢前台的暂扣看门狗、动作之后的善后）、`service`（JSON-RPC 请求处理）、
//!   `prompted`（权限「申请过」的标记与搬到安装包外后的一次性清除）；
//! - 只在 macOS 编译的：`server`（socket、单实例、调用方核对、闲置退出）、
//!   `peer`（代码签名核对）、`macos`（真实的 AX、截图、应用列表）、
//!   `macos_view`（画中画：按窗口取流与 H.264 编码、真实屏幕上的光标窗口、应用图标）、
//!   `logfile`（文件日志，只由 `main` 安装）。

pub mod base64;
pub mod config;
pub mod conversation;
pub mod cursor;
pub mod focus_guard;
mod foreground;
pub mod h264;
mod launch_watch;
pub mod prompted;
pub mod refusal;
pub mod screenshots;
pub mod service;
pub mod snapshot;
pub mod system;

#[cfg(any(target_os = "macos", target_os = "windows"))]
pub mod logfile;
#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(target_os = "macos")]
mod macos_view;
#[cfg(target_os = "macos")]
pub mod peer;
#[cfg(target_os = "macos")]
pub mod server;

#[cfg(target_os = "windows")]
pub mod peer_win;
#[cfg(target_os = "windows")]
pub mod server_win;
#[cfg(target_os = "windows")]
pub mod windows;
